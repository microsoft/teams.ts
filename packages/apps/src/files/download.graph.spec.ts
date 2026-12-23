import { createServer as createHttpServer, type Server } from 'http';
import https, { createServer as createHttpsServer } from 'https';
import { createServer, type AddressInfo } from 'net';
import { Readable } from 'stream';
import { inspect } from 'util';

import { isCancel } from 'axios';
import forge from 'node-forge';

import { ConversationType } from '@microsoft/teams.api';
import { Client as HttpClient, type ILogger } from '@microsoft/teams.common';

import { collectStream, openFileStream, type FileFetch, type GraphCredential } from './download';
import { FileAccessError, FileCredentialError, FileDownloadError, FileError, FileScopeNotSupportedError, FileUrlExpiredError } from './errors';
import { encodeSharingUrl } from './graph-share';

const CONTENT_URL = 'https://contoso.sharepoint.com/personal/a/Documents/report.pdf';

/** A JWT-shaped SharePoint token. Only its `aud` claim is read. */
const SP_TOKEN = `e30.${Buffer.from(JSON.stringify({ aud: '00000003-0000-0ff1-ce00-000000000000' })).toString('base64url')}.sig`;
/** A pre-authorized URL, because a bot turn with no SharePoint token sends only those. */
const DOWNLOAD_URL = 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1&tempauth=not-a-real-tempauth';
/** A pre-authorized URL with a synthetic value that expired in 2001. */
const EXPIRED_DOWNLOAD_URL = `https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1&tempauth=x.${Buffer.from(JSON.stringify({ exp: '1000000000' })).toString('base64url')}.x`;

/** Records every request the dispatcher makes, so the number of requests a route makes is observable rather than inferred. */
function recordingFetch(responses: Array<{ status: number; body?: string }>) {
  const calls: Array<{ url: string; authorization?: string; headers?: Record<string, string> }> = [];
  let i = 0;

  const fetch: FileFetch = async (url, init) => {
    calls.push({ url, authorization: init?.headers?.['Authorization'], headers: init?.headers });
    const next = responses[Math.min(i++, responses.length - 1)];
    return new Response(next.status === 200 ? (next.body ?? 'bytes') : (next.body ?? null), {
      status: next.status,
      headers: next.status === 200 ? { 'content-type': 'application/pdf' } : {},
    });
  };

  return { fetch, calls };
}

const appCredential: GraphCredential = { actor: 'app', token: async () => 'app-token' };
const agenticCredential: GraphCredential = { actor: 'agenticUser', token: async () => 'agent-token' };

/** A sharing link on another host than {@link CONTENT_URL}, so a test can tell which one was read. */
const LINK = 'https://contoso-my.sharepoint.com/:b:/g/personal/a/EaBcDeF?e=xYz12';
const GRAPH = 'https://graph.microsoft.com/v1.0/shares';
const REDACTED_SOURCE_URL = `${GRAPH}/u!redacted/driveItem/content`;

function target(over: Partial<{ scope: ConversationType; downloadUrl: string; contentUrl: string; tenantId: string }> = {}) {
  return { scope: 'personal' as ConversationType, ...over };
}

describe('graphShare fetch path', () => {
  it('resolves bytes through /shares on an agentic user\'s turn', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    const opened = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`);
    expect(opened.contentType).toBe('application/pdf');
  });

  it('addresses the sovereign host, with the API version, when the credential carries one', async () => {
    // The value the SDK derives is a host root, and the version is appended here rather than by a Graph client, so a mismatch produces a 404 that reads like a missing item.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const sovereign: GraphCredential = {
      actor: 'agenticUser',
      token: async () => 'agent-token',
      baseUrlRoot: 'https://graph.microsoft.us',
    };

    await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: sovereign });

    expect(calls[0].url.startsWith('https://graph.microsoft.us/v1.0/shares/')).toBe(true);
  });

  it('never sends the Graph token to the download URL, even when a credential is available', async () => {
    // This URL points at file storage, so the Graph token must not ride along.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
      fetch,
      credential: appCredential,
    });

    expect(calls[0].url).toBe(DOWNLOAD_URL);
    expect(calls[0].authorization).toBeUndefined();
  });

  it('uses the agentic credential when one is supplied', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(calls[0].authorization).toBe('Bearer agent-token');
  });

  it('asks Graph to redeem the link and keep the download on Graph, in one Prefer header', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(calls[0].headers).toEqual({ Authorization: 'Bearer agent-token', Prefer: 'redeemSharingLink, useGraphUrl' });
  });

  it('sends no Prefer header on a bot\'s download URL read', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ downloadUrl: DOWNLOAD_URL }), { fetch });

    expect(calls[0].url).toBe(DOWNLOAD_URL);
    expect(calls[0].headers?.['Prefer']).toBeUndefined();
  });

  it('reports a credential failure before making any request when the token resolves empty', async () => {
    // The identity has no consented Graph permissions. Detectable without a round trip, so this surfaces as a named failure rather than an opaque Graph 401.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const empty: GraphCredential = { actor: 'agenticUser', token: async () => undefined };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: empty })
    ).rejects.toBeInstanceOf(FileCredentialError);
    expect(calls).toHaveLength(0);
  });

  it('carries the acquisition failure as the cause when the credential throws', async () => {
    // A token that couldn't be acquired and a token without file permissions have different fixes, so the message says which one happened and carries the cause.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const throws: GraphCredential = {
      actor: 'agenticUser',
      token: async () => {
        throw new Error('AADSTS7000215: Invalid client secret provided.');
      },
    };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: throws })
    ).rejects.toMatchObject({
      name: 'FileCredentialError',
      actor: 'agenticUser',
      cause: 'AADSTS7000215: Invalid client secret provided.',
      message: 'cannot fetch file bytes through Graph: the agentic user\'s token could not be acquired (AADSTS7000215: Invalid client secret provided.)',
    });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['a non-Error value', 'tenantId is required', ' (tenantId is required)'],
    ['an Error with an empty message', new Error(''), ''],
  ])('says the token could not be acquired when the credential throws %s', async (_, thrown, suffix) => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const throws: GraphCredential = {
      actor: 'agenticUser',
      token: async () => {
        throw thrown;
      },
    };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: throws })
    ).rejects.toMatchObject({
      name: 'FileCredentialError',
      message: `cannot fetch file bytes through Graph: the agentic user's token could not be acquired${suffix}`,
    });
    expect(calls).toHaveLength(0);
  });

  it('reports a credential failure for a token carrying no roles and no scopes, before any request', async () => {
    // A token with no Graph permissions returns 401 generalException/spException, which is indistinguishable on the wire from a genuine denial but has a completely different fix. Reporting it as a refusal would send the developer to check file sharing when the real problem is that the identity has no Graph permissions at all, so it is ruled out before the request instead.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ aud: 'https://graph.microsoft.com', roles: [] })).toString('base64url');
    const rolelessToken = `${header}.${payload}.sig`;

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), {
        fetch,
        credential: { actor: 'agenticUser', token: async () => rolelessToken },
      })
    ).rejects.toMatchObject({ name: 'FileCredentialError', actor: 'agenticUser', message: expect.stringContaining('no usable Graph permissions') });

    expect(calls).toHaveLength(0);
  });

  it('reports a credential failure for a token whose scopes are all non-file, before any request', async () => {
    // The case `.default` creates and an emptiness check misses. A blueprint consented to unrelated Graph permissions returns a POPULATED `scp` with nothing file-capable in it, so "does the token carry any permission at all" passes and the developer gets a late 403 that decision 5 established is indistinguishable from "not shared with you".
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ scp: 'profile openid email Mail.Send Chat.ReadWrite User.Read.All' })
    ).toString('base64url');

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), {
        fetch,
        credential: { actor: 'agenticUser', token: async () => `${header}.${payload}.sig` },
      })
    ).rejects.toMatchObject({ name: 'FileCredentialError', actor: 'agenticUser' });

    expect(calls).toHaveLength(0);
  });

  it('proceeds when a delegated token carries a file-capable scope', async () => {
    // The shape the live blueprint issues: `.default` returns eleven scopes, of which only Files.ReadWrite.All and Sites.Read.All are file-capable.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ scp: 'profile openid email Mail.Send Files.ReadWrite.All Sites.Read.All' })
    ).toString('base64url');

    await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      credential: { actor: 'agenticUser', token: async () => `${header}.${payload}.sig` },
    });

    expect(calls).toHaveLength(1);
  });

  it('proceeds when the token carries application roles', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ roles: ['Files.Read.All'] })).toString('base64url');

    await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      credential: { actor: 'agenticUser', token: async () => `${header}.${payload}.sig` },
    });

    expect(calls).toHaveLength(1);
  });

  it('proceeds when the token carries delegated scopes, as an agentic user token does', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ scp: 'profile openid Files.Read.All' })).toString('base64url');

    await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      credential: { actor: 'agenticUser', token: async () => `${header}.${payload}.sig` },
    });

    expect(calls).toHaveLength(1);
  });

  it('fails open on a token that is not a decodable JWT', async () => {
    // An unexpected token shape must not block a fetch that might have worked.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      credential: { actor: 'agenticUser', token: async () => 'not-a-jwt' },
    });

    expect(calls).toHaveLength(1);
  });

  it('maps 403 to an access failure naming the actor and carrying the status', async () => {
    const { fetch } = recordingFetch([{ status: 403 }]);

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toMatchObject({ name: 'FileAccessError', status: 403, actor: 'agenticUser' });
  });

  it('keeps 401 distinguishable from 403 rather than collapsing both into one reason', async () => {
    const { fetch } = recordingFetch([{ status: 401 }]);

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileAccessError);
    expect((error as FileAccessError).status).toBe(401);
    expect((error as FileAccessError).message).toContain('rejected');
    expect((error as FileAccessError).message).not.toContain('never have been shared');
  });

  it('carries the service message on a status other than 401 or 403', async () => {
    // For an identity with no provisioned drive, Graph answers the drive lookup rather than the sharing token, and the service message is the only thing that says so.
    const { fetch } = recordingFetch([
      {
        status: 404,
        body: JSON.stringify({ error: { code: 'ResourceNotFound', message: 'Unable to retrieve the mysite URL.' } }),
      },
    ]);

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileDownloadError);
    expect(error).toMatchObject({
      reason: 'notFound',
      status: 404,
      errorCode: 'ResourceNotFound',
      details: 'ResourceNotFound: Unable to retrieve the mysite URL.',
    });
    expect((error as Error).message).toMatch(/404.*\(service said: ResourceNotFound: Unable to retrieve the mysite URL\.\)$/s);
  });

  it.each([
    [404, undefined, 'notFound'],
    [429, undefined, 'throttled'],
    [503, '30', 'throttled'],
    [503, undefined, 'failed'],
    [500, undefined, 'failed'],
    [400, undefined, 'failed'],
    [409, undefined, 'failed'],
    [410, undefined, 'failed'],
  ] as const)('throws FileDownloadError for a %i (Retry-After %s) as %s', async (status, retryAfter, reason) => {
    const fetch: FileFetch = async () =>
      new Response(JSON.stringify({ error: { code: 'someCode', message: 'Graph said so.' } }), {
        status,
        headers: { 'content-type': 'application/json', ...(retryAfter ? { 'retry-after': retryAfter } : {}) },
      });

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileDownloadError);
    expect(error).toMatchObject({ reason, status, errorCode: 'someCode', retryAfter, details: 'someCode: Graph said so.' });
  });

  it('throws FileDownloadError when a success response has no body', async () => {
    const fetch: FileFetch = async () => new Response(null, { status: 200 });

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileDownloadError);
    expect(error).toMatchObject({ reason: 'failed', status: 200 });
  });

  it('keeps a non-JSON error body as the details, with no error code', async () => {
    const { fetch } = recordingFetch([{ status: 502, body: 'Bad gateway' }]);

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect(error).toMatchObject({ reason: 'failed', status: 502, details: 'Bad gateway' });
    expect((error as FileDownloadError).errorCode).toBeUndefined();
  });

  it('surfaces the caller\'s cancel, not a download error, when the caller aborts while the error body is read', async () => {
    const controller = new AbortController();
    const fetch: FileFetch = async () => {
      controller.abort();
      return new Response(JSON.stringify({ error: { code: 'itemNotFound' } }), { status: 404 });
    };

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      signal: controller.signal,
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
  });

});

describe('the Graph route outside personal scope', () => {
  it('opens for an Agentic User in group chat and channel, as one /shares read carrying the agent token', async () => {
    for (const scope of ['groupChat', 'channel']) {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      const opened = await openFileStream(target({ scope, contentUrl: CONTENT_URL }), {
        fetch,
        credential: agenticCredential,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain(`/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`);
      expect(calls[0].authorization).toContain('agent-token');
      expect(opened.contentType).toBe('application/pdf');
    }
  });

  it('stays closed on a bot turn, before any request', async () => {
    for (const scope of ['groupChat', 'channel']) {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      await expect(
        openFileStream(target({ scope, contentUrl: CONTENT_URL }), { fetch, credential: appCredential })
      ).rejects.toMatchObject({ constructor: FileScopeNotSupportedError, scope });
      expect(calls).toHaveLength(0);
    }
  });

  it('reports the scope, not a missing credential, when no credential exists', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await expect(
      openFileStream(target({ scope: 'groupChat', contentUrl: CONTENT_URL }), { fetch })
    ).rejects.toBeInstanceOf(FileScopeNotSupportedError);
    expect(calls).toHaveLength(0);
  });

  it('stays closed in a scope it does not recognize, even for an Agentic User', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await expect(
      openFileStream(target({ scope: 'meeting', contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toMatchObject({ constructor: FileScopeNotSupportedError, scope: 'meeting' });
    expect(calls).toHaveLength(0);
  });
});

describe('an expired pre-authorized URL', () => {
  it('releases the response body rather than leaving the connection open', async () => {
    // The success path returns the stream to the caller, who owns closing it. On a failure path there is no caller to
    // hand it to, so the fetch path must discard it itself. Expiry and denial are the headline error modes for this
    // feature, so this is a common path rather than an edge, and a regression would leak a connection per failure
    // while leaving every success test green.
    let cancelled = false;
    const fetch: FileFetch = async () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { status: 401 }
      );

    await expect(
      openFileStream(target({ downloadUrl: EXPIRED_DOWNLOAD_URL }), { fetch, credential: appCredential })
    ).rejects.toThrow(FileUrlExpiredError);

    expect(cancelled).toBe(true);
  });

  it('is terminal: it throws FileUrlExpiredError', async () => {
    const { fetch } = recordingFetch([{ status: 401 }]);

    await expect(
      openFileStream(target({ downloadUrl: EXPIRED_DOWNLOAD_URL }), { fetch, credential: appCredential })
    ).rejects.toThrow(FileUrlExpiredError);
  });

  it('still throws FileUrlExpiredError when no credential exists', async () => {
    const { fetch } = recordingFetch([{ status: 401 }]);

    await expect(
      openFileStream(target({ downloadUrl: EXPIRED_DOWNLOAD_URL, contentUrl: CONTENT_URL }), { fetch })
    ).rejects.toThrow(FileUrlExpiredError);
  });

  it('throws FileUrlExpiredError, not a Graph error, when the app never adopted Graph', async () => {
    // The realistic shape of an existing bot: it has credentials and real payloads always carry a contentUrl. What it does not have is a consented Graph permission. Reporting access-denied here would name a consent this app never asked for and would silently stop matching any existing `catch (e instanceof FileUrlExpiredError)`.
    const { fetch, calls } = recordingFetch([{ status: 401 }]);
    const unconsented: GraphCredential = { actor: 'app', token: async () => undefined };

    await expect(
      openFileStream(target({ downloadUrl: EXPIRED_DOWNLOAD_URL, contentUrl: CONTENT_URL }), { fetch, credential: unconsented })
    ).rejects.toThrow(FileUrlExpiredError);

    // And it must not have spent a request finding that out.
    expect(calls).toHaveLength(1);
  });

  it('still reports a credential failure on a file that never had a URL', async () => {
    // With no pre-authorized URL there is no expiry to report, so Graph's own failure is the only true account of what went wrong.
    const { fetch } = recordingFetch([{ status: 200 }]);
    const unconsented: GraphCredential = { actor: 'agenticUser', token: async () => undefined };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: unconsented })
    ).rejects.toMatchObject({ name: 'FileCredentialError', actor: 'agenticUser' });
  });

  it('keeps what the service actually said on a denial', async () => {
    // A `403` covers both an unconsented scope and a never-shared file, because the SDK cannot tell them apart. The service can, and says so in prose, so dropping that text would destroy the only signal that distinguishes them.
    const { fetch } = recordingFetch([
      { status: 403, body: '{"error":{"code":"accessDenied","message":"The caller does not have permission"}}' },
    ]);

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toMatchObject({
      status: 403,
      details: 'accessDenied: The caller does not have permission',
    });
  });

  it('falls back to raw text when the service does not reply with a Graph envelope', async () => {
    // A 401 can come from the edge as HTML rather than Graph JSON, so the parser must not assume an envelope.
    const { fetch } = recordingFetch([{ status: 401, body: '<html><body>Access Denied</body></html>' }]);

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toMatchObject({ details: '<html><body>Access Denied</body></html>' });
  });

  it('points an agentic user at the docs for its Graph permissions', async () => {
    // The guidance links the docs on how an agentic user gets its Graph permissions.
    const { fetch } = recordingFetch([{ status: 200 }]);
    const agentic: GraphCredential = { actor: 'agenticUser', token: async () => undefined };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agentic })
    ).rejects.toThrow(/learn\.microsoft\.com\/entra\/agent-id/);
  });

});

/**
 * An agentic user's turn reads through Graph, by the file's sharing link when it has one, and never requests the bot's SharePoint token.
 */
describe('an agentic user\'s turn', () => {
  const sharePointCredential = () => {
    const token = jest.fn(async () => SP_TOKEN);
    return { token, credential: { conversationTenantId: 'tenant-1', token } };
  };

  it.each(['personal', 'groupChat', 'channel'] as ConversationType[])(
    'reads a %s file through Graph as the agentic user, with no SharePoint token',
    async (scope) => {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);
      const sharePoint = sharePointCredential();

      const opened = await openFileStream(target({ scope, downloadUrl: LINK, contentUrl: CONTENT_URL }), {
        fetch,
        credential: agenticCredential,
        sharePointCredential: sharePoint.credential,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe(`${GRAPH}/${encodeSharingUrl(LINK)}/driveItem/content`);
      expect(calls[0].authorization).toContain('agent-token');
      expect(sharePoint.token).not.toHaveBeenCalled();
      expect(opened.sourceUrl).toBe(REDACTED_SOURCE_URL);
    }
  );

  it.each([
    ['personal', undefined],
    ['personal', DOWNLOAD_URL],
    ['groupChat', undefined],
    ['groupChat', DOWNLOAD_URL],
    ['channel', undefined],
    ['channel', DOWNLOAD_URL],
  ] as [ConversationType, string | undefined][])(
    'refuses a %s file with no contentUrl before any request (download URL: %s)',
    async (scope, downloadUrl) => {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);
      const sharePoint = sharePointCredential();

      const error = await openFileStream(target({ scope, ...(downloadUrl ? { downloadUrl } : {}) }), {
        fetch,
        credential: agenticCredential,
        sharePointCredential: sharePoint.credential,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(FileError);
      expect((error as Error).message).toBe('cannot download file: no content URL is available');
      expect(calls).toHaveLength(0);
      expect(sharePoint.token).not.toHaveBeenCalled();
    }
  );

  it('stays closed in a scope it does not recognize', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await expect(
      openFileStream(target({ scope: 'meeting', downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
        fetch,
        credential: agenticCredential,
      })
    ).rejects.toMatchObject({ constructor: FileScopeNotSupportedError, scope: 'meeting' });
    expect(calls).toHaveLength(0);
  });
});

describe('a bot turn', () => {
  it('reads a personal file from the downloadUrl with the SharePoint token, not through Graph', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const token = jest.fn(async () => SP_TOKEN);

    await openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
      fetch,
      credential: appCredential,
      sharePointCredential: { conversationTenantId: 'tenant-1', token },
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(DOWNLOAD_URL);
    expect(calls[0].authorization).toBe(`Bearer ${SP_TOKEN}`);
    expect(token).toHaveBeenCalledTimes(1);
  });

  it('reads a pre-authorized downloadUrl without a token when there is no SharePoint credential, never through Graph', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    const opened = await openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
      fetch,
      credential: appCredential,
    });

    expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: undefined }]);
    expect(opened.sourceUrl).toBe(DOWNLOAD_URL);
  });

  // With no Graph credential, as on any turn that isn't an agentic user's, it reads like a bot.
  it.each([
    ['an app credential', appCredential],
    ['no credential', undefined],
  ] as [string, GraphCredential | undefined][])(
    'refuses a personal file with only a contentUrl before any request, with %s',
    async (_, credential) => {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);
      const token = jest.fn(async () => SP_TOKEN);

      const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
        fetch,
        credential,
        sharePointCredential: { conversationTenantId: 'tenant-1', token },
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(FileError);
      expect((error as Error).message).toBe('cannot download personal file: no download URL is available');
      expect(calls).toHaveLength(0);
      expect(token).not.toHaveBeenCalled();
    }
  );

  it('keeps the scope error in group chat and channel, before any request', async () => {
    for (const scope of ['groupChat', 'channel'] as ConversationType[]) {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      await expect(
        openFileStream(target({ scope, downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
          fetch,
          credential: appCredential,
        })
      ).rejects.toMatchObject({ constructor: FileScopeNotSupportedError, scope });
      expect(calls).toHaveLength(0);
    }
  });
});

describe('a Graph error body', () => {
  it('stops reading an oversized error body instead of buffering it whole', async () => {
    // The limit bounds what is retained, so trimming after the read would still let the whole body be buffered first.
    // A stream is used rather than a string so what the reader consumed is observable: `Response.text()` would drain
    // it regardless and prove nothing.
    let produced = 0;
    const oversized = new ReadableStream<Uint8Array>({
      pull(controller) {
        produced += 64 * 1024;
        controller.enqueue(new Uint8Array(64 * 1024).fill(0x61));

        if (produced >= 4 * 1024 * 1024) {
          controller.close();
        }
      },
    });

    const fetch: FileFetch = async () => new Response(oversized, { status: 403 });

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toMatchObject({ name: 'FileAccessError', status: 403 });

    // A small constant rather than the 4MB the body offers. The exact figure is the stream's own queue depth, which
    // pre-pulls a chunk or two ahead of the reader; what matters is that it does not scale with the body.
    expect(produced).toBeLessThanOrEqual(256 * 1024);
  });

  it('marks an error body that ran past the limit as truncated', async () => {
    const { fetch } = recordingFetch([{ status: 403, body: 'x'.repeat(8192) }]);

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toMatchObject({ details: expect.stringMatching(/\.\.\.$/) });
  });
});

/** An HTTPS server on 127.0.0.1 with a self-signed certificate that the default agent trusts until it closes. */
async function trustedHttpsServer(handler: Parameters<typeof createHttpsServer>[1]): Promise<{ root: string; close: () => void }> {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.validity.notBefore = new Date(Date.now() - 60_000);
  cert.validity.notAfter = new Date(Date.now() + 3_600_000);
  cert.setSubject([{ name: 'commonName', value: '127.0.0.1' }]);
  cert.setIssuer([{ name: 'commonName', value: '127.0.0.1' }]);
  cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 7, ip: '127.0.0.1' }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  const server = createHttpsServer({ key: forge.pki.privateKeyToPem(keys.privateKey), cert: certPem }, handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const trusted = https.globalAgent.options.ca;
  https.globalAgent.options.ca = certPem;
  return {
    root: `https://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => {
      https.globalAgent.options.ca = trusted;
      server.close();
    },
  };
}

describe('an agentic user Graph read that fails in the HTTP client', () => {
  async function listening(server: Server | ReturnType<typeof createServer>): Promise<string> {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  function readAs(baseUrlRoot: string, signal?: AbortSignal) {
    return openFileStream(target({ contentUrl: CONTENT_URL }), {
      httpClient: new HttpClient(),
      signal,
      credential: { actor: 'agenticUser', token: async () => 'agent-token', baseUrlRoot },
    });
  }

  function expectNothingSecretPrinted(error: unknown, baseUrlRoot: string) {
    const url = `${baseUrlRoot}/v1.0/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`;
    // Still readable, so a caller can inspect what was requested.
    expect((error as { config?: { url?: string } }).config?.url).toBe(url);
    expect((error as { request?: unknown }).request).toBeDefined();
    for (const printed of [
      JSON.stringify(error),
      inspect(error, { depth: null }),
      JSON.stringify((error as { toJSON?: () => unknown }).toJSON?.()),
      (error as Error).message,
    ]) {
      expect(printed).not.toContain('agent-token');
      expect(printed).not.toContain(encodeSharingUrl(CONTENT_URL));
      expect(printed).not.toContain(CONTENT_URL);
      expect(printed).not.toContain('HOPSECRET');
    }
  }

  it('prints neither the token nor the sharing link when a link read gets no response', async () => {
    const server = createServer((socket) => socket.destroy());
    const root = await listening(server);

    try {
      const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), {
        httpClient: new HttpClient(),
        credential: { actor: 'agenticUser', token: async () => 'agent-token', baseUrlRoot: root },
      }).catch((err: unknown) => err);

      expect(error).toMatchObject({ isAxiosError: true, code: 'ECONNRESET' });
      for (const printed of [JSON.stringify(error), inspect(error, { depth: null }), JSON.stringify((error as { toJSON: () => unknown }).toJSON()), (error as Error).message]) {
        expect(printed).not.toContain('agent-token');
        expect(printed).not.toContain(LINK);
        expect(printed).not.toContain(encodeSharingUrl(LINK));
      }
    } finally {
      server.close();
    }
  });

  it('prints neither the token nor the address when the request gets no response', async () => {
    const server = createServer((socket) => socket.destroy());
    const root = await listening(server);

    try {
      const error = await readAs(root).catch((err: unknown) => err);

      expect(error).toMatchObject({ isAxiosError: true, code: 'ECONNRESET' });
      expectNothingSecretPrinted(error, root);
    } finally {
      server.close();
    }
  });

  it('prints neither the token nor the address when the caller aborts before the response', async () => {
    const controller = new AbortController();
    const server = createHttpServer(() => controller.abort());
    const root = await listening(server);

    try {
      const error = await readAs(root, controller.signal).catch((err: unknown) => err);

      expect(isCancel(error)).toBe(true);
      expectNothingSecretPrinted(error, root);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it('prints neither the token nor the address when a redirect to http is refused', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(302, { location: 'http://storage.example/bytes' });
      res.end();
    });
    const root = await listening(server);

    try {
      const error = await readAs(root).catch((err: unknown) => err);

      expect(String((error as Error).message)).toMatch(/must use https/);
      expectNothingSecretPrinted(error, root);
    } finally {
      server.close();
    }
  });

  it('prints neither the token nor the address when the request fails on an https redirect hop', async () => {
    const hop = createServer((socket) => socket.destroy());
    const hopRoot = await listening(hop);
    const server = createHttpServer((_req, res) => {
      res.writeHead(302, { location: `${hopRoot.replace('http:', 'https:')}/sites/a/download.aspx?tempauth=HOPSECRET` });
      res.end();
    });
    const root = await listening(server);

    try {
      const error = await readAs(root).catch((err: unknown) => err);

      expect(error).toMatchObject({ isAxiosError: true, code: 'ECONNRESET' });
      expectNothingSecretPrinted(error, root);
    } finally {
      server.close();
      hop.close();
    }
  });

  it('prints neither the token nor the address when the caller aborts while the body is read', async () => {
    const server = createHttpServer((_req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('partial');
    });
    const root = await listening(server);
    const controller = new AbortController();

    try {
      const { stream } = await readAs(root, controller.signal);
      const reader = stream.getReader();
      await reader.read();
      controller.abort();
      const error = await reader.read().catch((err: unknown) => err);

      expect(isCancel(error)).toBe(true);
      expectNothingSecretPrinted(error, root);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe('an agentic user\'s file read by its sharing link', () => {
  const contentUrlAddress = `${GRAPH}/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`;
  const linkAddress = `${GRAPH}/${encodeSharingUrl(LINK)}/driveItem/content`;

  it('reads the contentUrl, and returns its real address, when the card has no link', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    const opened = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(calls.map((call) => call.url)).toEqual([contentUrlAddress]);
    expect(opened.sourceUrl).toBe(contentUrlAddress);
  });

  it('keeps the link out of the returned address', async () => {
    const { fetch } = recordingFetch([{ status: 200 }]);

    const opened = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(opened.sourceUrl).toBe(REDACTED_SOURCE_URL);
    expect(opened.sourceUrl).not.toContain(encodeSharingUrl(LINK));
  });

  it.each([
    ['a tenant', 'tenant-1', contentUrlAddress],
    ['a padded tenant', ' tenant-1 ', contentUrlAddress],
    ['an empty tenant', '', linkAddress],
    ['a whitespace-only tenant', ' \t ', linkAddress],
    ['a tenant of only line breaks and form feeds', '\n\r\v\f', linkAddress],
    ['a tenant of only a non-breaking space', '\u00a0', contentUrlAddress],
  ])('reads the right address for a card with %s', async (_, tenantId, expected) => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL, tenantId }), { fetch, credential: agenticCredential });

    expect(calls.map((call) => call.url)).toEqual([expected]);
  });

  it.each([
    ['a tempauth parameter', 'https://contoso.sharepoint.com/_layouts/15/download.aspx?UniqueId=1&tempauth=v1.abc', contentUrlAddress],
    ['an upper-case TEMPAUTH parameter', 'https://contoso.sharepoint.com/_layouts/15/download.aspx?TempAuth=v1.abc', contentUrlAddress],
    ['tempauth only in its path', 'https://contoso.sharepoint.com/tempauth/download.aspx?UniqueId=1', `${GRAPH}/${encodeSharingUrl('https://contoso.sharepoint.com/tempauth/download.aspx?UniqueId=1')}/driveItem/content`],
    ['a bare tempauth key', 'https://contoso.sharepoint.com/_layouts/15/download.aspx?tempauth', contentUrlAddress],
    ['tempauth only in its fragment', 'https://contoso.sharepoint.com/download.aspx?x=1#tempauth=v1', `${GRAPH}/${encodeSharingUrl('https://contoso.sharepoint.com/download.aspx?x=1#tempauth=v1')}/driveItem/content`],
    ['tempauth only as a value', 'https://contoso.sharepoint.com/download.aspx?x=tempauth', `${GRAPH}/${encodeSharingUrl('https://contoso.sharepoint.com/download.aspx?x=tempauth')}/driveItem/content`],
  ])('reads the right address for a card whose downloadUrl has %s', async (_, downloadUrl, expected) => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const warnings: string[] = [];
    const log = { warn: (message: string) => warnings.push(message), debug: () => undefined } as unknown as ILogger;

    await openFileStream(target({ downloadUrl, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential, log });

    expect(calls.map((call) => call.url)).toEqual([expected]);
    expect(warnings).toEqual([]);
  });

  it.each(['personal', 'groupChat', 'channel'] as ConversationType[])('reads a %s bot card that names a tenant by its contentUrl, through the HTTP client too', async (scope) => {
    const urls: string[] = [];
    const client = {
      get: async (url: string) => {
        urls.push(url);
        return { status: 200, statusText: 'OK', data: Readable.from([Buffer.from('bytes')]), headers: {} };
      },
    } as unknown as HttpClient;
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const card = target({ scope, downloadUrl: LINK, contentUrl: CONTENT_URL, tenantId: 'tenant-1' });

    const viaFetch = await openFileStream(card, { fetch, credential: agenticCredential });
    const viaClient = await openFileStream(card, { httpClient: client, credential: agenticCredential });

    expect(calls.map((call) => call.url)).toEqual([contentUrlAddress]);
    expect(urls).toEqual([contentUrlAddress]);
    expect(viaFetch.sourceUrl).toBe(contentUrlAddress);
    expect(viaClient.sourceUrl).toBe(contentUrlAddress);
  });

  describe('a 401 after a redirect', () => {
    function answeredBy(finalUrl: string): FileFetch {
      return async () => {
        const response = new Response(JSON.stringify({ error: { code: 'unauthorized', message: 'Unsupported app only token.' } }), { status: 401 });
        Object.defineProperty(response, 'url', { value: finalUrl });
        return response;
      };
    }

    it('says the redirect was refused when another host answered, keeping the service text in details', async () => {
      const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), {
        fetch: answeredBy('https://contoso-my.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1'),
        credential: agenticCredential,
      }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(FileAccessError);
      expect(error).toMatchObject({ status: 401, details: 'unauthorized: Unsupported app only token.' });
      expect((error as Error).message).toBe(
        'cannot fetch file bytes through Graph: the redirect to SharePoint was refused for the agentic user. The tenant may have turned off pre-authenticated download URLs (service said: unauthorized: Unsupported app only token.)'
      );
    });

    it.each([
      ['Graph answered', linkAddress],
      ['the final URL is unknown', ''],
    ])('keeps the token guidance when %s', async (_, finalUrl) => {
      const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), {
        fetch: answeredBy(finalUrl),
        credential: agenticCredential,
      }).catch((err: unknown) => err);

      expect((error as Error).message).toContain('was rejected');
      expect((error as Error).message).not.toContain('redirect');
    });

    it('reads the final URL from the HTTP client', async () => {
      const client = {
        get: async () => ({
          status: 401,
          statusText: 'Unauthorized',
          data: Readable.from([Buffer.from('')]),
          headers: {},
          request: { res: { responseUrl: 'https://contoso-my.sharepoint.com/personal/a/download.aspx' } },
        }),
      } as unknown as HttpClient;

      const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), {
        httpClient: client,
        credential: agenticCredential,
      }).catch((err: unknown) => err);

      expect((error as Error).message).toContain('the redirect to SharePoint was refused');
    });

    it('reads the final URL from a real redirect through the HTTP client', async () => {
      const storage = await trustedHttpsServer((_req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: 'Unsupported app only token.' } }));
      });
      const graph = createHttpServer((_req, res) => {
        res.writeHead(302, { location: `${storage.root}/personal/a/download.aspx` });
        res.end();
      });
      await new Promise<void>((resolve) => graph.listen(0, '127.0.0.1', resolve));

      try {
        const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
          httpClient: new HttpClient(),
          credential: { ...agenticCredential, baseUrlRoot: `http://127.0.0.1:${(graph.address() as AddressInfo).port}` },
        }).catch((err: unknown) => err);

        expect(error).toBeInstanceOf(FileAccessError);
        expect((error as Error).message).toContain('the redirect to SharePoint was refused');
      } finally {
        graph.close();
        storage.close();
      }
    });

    it('replaces an address on the host Graph redirected to in that host\'s refusal', async () => {
      const storage = await trustedHttpsServer((req, res) => {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'unauthorized', message: `Rejected https://127.0.0.1:${req.socket.localPort}${req.url} for this caller.` } }));
      });
      const graph = createHttpServer((_req, res) => {
        res.writeHead(302, { location: `${storage.root}/personal/a/download.aspx?UniqueId=1&tempauth=HOPSECRET` });
        res.end();
      });
      await new Promise<void>((resolve) => graph.listen(0, '127.0.0.1', resolve));

      try {
        const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
          httpClient: new HttpClient(),
          credential: { ...agenticCredential, baseUrlRoot: `http://127.0.0.1:${(graph.address() as AddressInfo).port}` },
        }).catch((err: unknown) => err);

        expect(error).toBeInstanceOf(FileAccessError);
        expect((error as FileAccessError).details).toBe('unauthorized: Rejected redacted for this caller.');
        expect((error as Error).message).toContain('the redirect to SharePoint was refused');
        expect((error as Error).message).not.toContain('HOPSECRET');
      } finally {
        graph.close();
        storage.close();
      }
    });

    it('keeps the token and the Prefer header when Graph redirects to another Graph address', async () => {
      const seen: Array<{ url?: string; authorization?: string; prefer?: string }> = [];
      const graph = await trustedHttpsServer((req, res) => {
        seen.push({ url: req.url, authorization: req.headers.authorization, prefer: String(req.headers.prefer) });
        if (req.url?.startsWith('/v1.0/shares/')) {
          res.writeHead(302, { location: '/v1.0/drives/b!1/items/01/content' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/pdf' });
        res.end('bytes');
      });

      try {
        const opened = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), {
          httpClient: new HttpClient(),
          credential: { ...agenticCredential, baseUrlRoot: graph.root },
        });

        expect(Buffer.from(await collectStream(opened.stream)).toString()).toBe('bytes');
        expect(seen).toEqual([
          { url: `/v1.0/shares/${encodeSharingUrl(LINK)}/driveItem/content`, authorization: 'Bearer agent-token', prefer: 'redeemSharingLink, useGraphUrl' },
          { url: '/v1.0/drives/b!1/items/01/content', authorization: 'Bearer agent-token', prefer: 'redeemSharingLink, useGraphUrl' },
        ]);
      } finally {
        graph.close();
      }
    });

    it('says the redirect was refused on a contentUrl read too', async () => {
      const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
        fetch: answeredBy('https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1'),
        credential: agenticCredential,
      }).catch((err: unknown) => err);

      expect((error as Error).message).toContain('the redirect to SharePoint was refused');
    });

    it('keeps the token guidance when the HTTP client reports Graph as the final URL', async () => {
      const client = {
        get: async () => ({
          status: 401,
          statusText: 'Unauthorized',
          data: Readable.from([Buffer.from('')]),
          headers: {},
          request: { res: { responseUrl: linkAddress } },
        }),
      } as unknown as HttpClient;

      const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), {
        httpClient: client,
        credential: agenticCredential,
      }).catch((err: unknown) => err);

      expect((error as Error).message).toContain('was rejected');
      expect((error as Error).message).not.toContain('redirect');
    });

    it('keeps the access guidance on a 403 from another host', async () => {
      const fetch: FileFetch = async () => {
        const response = new Response(null, { status: 403 });
        Object.defineProperty(response, 'url', { value: 'https://contoso-my.sharepoint.com/personal/a/download.aspx' });
        return response;
      };

      const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

      expect((error as Error).message).toContain('access was denied');
      expect((error as Error).message).not.toContain('redirect');
    });
  });

  describe('with and without pre-authenticated URLs', () => {
    function recordingClient() {
      const configs: Array<{ url: string; beforeRedirect?: (redirect: Record<string, any>) => void }> = [];
      const client = {
        get: async (url: string, config: { beforeRedirect?: (redirect: Record<string, any>) => void }) => {
          configs.push({ url, beforeRedirect: config.beforeRedirect });
          return { status: 200, statusText: 'OK', data: Readable.from([Buffer.from('bytes')]), headers: { 'content-type': 'application/pdf' } };
        },
      } as unknown as HttpClient;
      return { client, configs };
    }

    it.each([
      ['the link', LINK, linkAddress, REDACTED_SOURCE_URL],
      ['the contentUrl', undefined, contentUrlAddress, contentUrlAddress],
    ])('reads %s when Graph redirects, dropping the token and keeping Prefer on the hop', async (_, downloadUrl, address, sourceUrl) => {
      const { client, configs } = recordingClient();

      const opened = await openFileStream(target({ downloadUrl, contentUrl: CONTENT_URL }), { httpClient: client, credential: agenticCredential });
      const hop = {
        protocol: 'https:',
        host: 'contoso-my.sharepoint.com',
        headers: { Authorization: 'Bearer agent-token', Prefer: 'redeemSharingLink, useGraphUrl' },
      };
      configs[0].beforeRedirect!(hop);

      expect(configs.map((config) => config.url)).toEqual([address]);
      expect(hop.headers).toEqual({ Prefer: 'redeemSharingLink, useGraphUrl' });
      expect(new TextDecoder().decode(await collectStream(opened.stream))).toBe('bytes');
      expect(opened.sourceUrl).toBe(sourceUrl);
    });

    it.each([
      ['the link', LINK, linkAddress, REDACTED_SOURCE_URL],
      ['the contentUrl', undefined, contentUrlAddress, contentUrlAddress],
    ])('reads %s when Graph answers without a redirect', async (_, downloadUrl, address, sourceUrl) => {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      const opened = await openFileStream(target({ downloadUrl, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

      expect(calls.map((call) => call.url)).toEqual([address]);
      expect(calls[0].headers).toEqual({ Authorization: 'Bearer agent-token', Prefer: 'redeemSharingLink, useGraphUrl' });
      expect(opened.sourceUrl).toBe(sourceUrl);
    });

    it.each([
      ['the link', LINK, linkAddress, REDACTED_SOURCE_URL],
      ['the contentUrl', undefined, contentUrlAddress, contentUrlAddress],
    ])('reads %s through the HTTP client when Graph answers without a redirect', async (_, downloadUrl, address, sourceUrl) => {
      const { client, configs } = recordingClient();

      const opened = await openFileStream(target({ downloadUrl, contentUrl: CONTENT_URL }), { httpClient: client, credential: agenticCredential });

      expect(configs.map((config) => config.url)).toEqual([address]);
      expect(new TextDecoder().decode(await collectStream(opened.stream))).toBe('bytes');
      expect(opened.sourceUrl).toBe(sourceUrl);
    });
  });
});

describe('an agentic user\'s read refused with a 401 or 403', () => {
  it('carries the service\'s error code', async () => {
    const fetch: FileFetch = async () =>
      new Response(JSON.stringify({ error: { code: 'accessDenied', message: 'Access denied' } }), { status: 403, headers: { 'content-type': 'application/json' } });

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileAccessError);
    expect(error).toMatchObject({ status: 403, errorCode: 'accessDenied', details: 'accessDenied: Access denied' });
  });

  it('surfaces the caller\'s cancel, not an access error, when the caller aborts while the error body is read', async () => {
    const controller = new AbortController();
    const fetch: FileFetch = async () => {
      controller.abort();
      return new Response(JSON.stringify({ error: { code: 'accessDenied' } }), { status: 403 });
    };

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
      fetch,
      signal: controller.signal,
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
  });

  it('surfaces the caller\'s cancel through the HTTP client too', async () => {
    const controller = new AbortController();
    const client = {
      get: async () => {
        controller.abort();
        return {
          status: 403,
          statusText: 'Forbidden',
          data: Readable.from([Buffer.from('{"error":{"code":"accessDenied"}}')]),
          headers: { 'content-type': 'application/json' },
        };
      },
    } as unknown as HttpClient;

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), {
      httpClient: client,
      signal: controller.signal,
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
  });
});

describe('an agentic user\'s link read that falls back to the contentUrl', () => {
  const linkAddress = `${GRAPH}/${encodeSharingUrl(LINK)}/driveItem/content`;
  const contentUrlAddress = `${GRAPH}/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`;

  type Answer = { status: number; code?: string; retryAfter?: string } | Error;

  /** A fetch that answers the link read with `link` and the contentUrl read with `contentUrl`, and records each request and whether the previous response's body was read first. */
  function routedFetch(link: Answer, contentUrl: Answer) {
    const calls: Array<{ url: string; headers?: Record<string, string>; previousBodyRead: boolean }> = [];
    let previousBodyRead = true;
    const fetch: FileFetch = async (url, init) => {
      calls.push({ url, headers: init?.headers, previousBodyRead });
      const answer = url === linkAddress ? link : contentUrl;
      if (answer instanceof Error) {
        throw answer;
      }

      if (answer.status === 200) {
        return new Response('bytes', { status: 200, headers: { 'content-type': 'application/pdf' } });
      }

      previousBodyRead = false;
      const text = JSON.stringify({ error: { code: answer.code, message: `Graph says ${answer.status}.` } });
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          previousBodyRead = true;
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
      return new Response(body, {
        status: answer.status,
        headers: { 'content-type': 'application/json', ...(answer.retryAfter ? { 'retry-after': answer.retryAfter } : {}) },
      });
    };
    return { fetch, calls };
  }

  function recordingLog() {
    const warnings: string[] = [];
    const log = { warn: (message: string) => warnings.push(message), debug: () => {}, info: () => {}, error: () => {}, log: () => {} } as unknown as ILogger;
    return { log, warnings };
  }

  function read(fetch: FileFetch, options: { log?: ILogger; signal?: AbortSignal } = {}) {
    return openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential, ...options });
  }

  it.each([
    [400, 'invalidRequest'],
    [403, 'accessDenied'],
    [404, 'itemNotFound'],
  ])('reads the contentUrl once after a link %i, and warns once without either address', async (status, code) => {
    const { fetch, calls } = routedFetch({ status, code }, { status: 200 });
    const { log, warnings } = recordingLog();

    const opened = await read(fetch, { log });

    expect(calls.map((call) => call.url)).toEqual([linkAddress, contentUrlAddress]);
    expect(calls[1].headers?.['Prefer']).toBe('redeemSharingLink, useGraphUrl');
    expect(calls[1].previousBodyRead).toBe(true);
    expect(opened.sourceUrl).toBe(contentUrlAddress);
    expect(warnings).toEqual([
      `the file's sharing link couldn't be read (status ${status}, code ${code}), so the SDK is reading its contentUrl on the developer's behalf`,
    ]);
  });

  it('falls back without a logger', async () => {
    const { fetch } = routedFetch({ status: 403, code: 'accessDenied' }, { status: 200 });

    await expect(read(fetch)).resolves.toMatchObject({ sourceUrl: contentUrlAddress });
  });

  it.each([
    [400, FileDownloadError],
    [403, FileAccessError],
    [404, FileDownloadError],
  ])('throws the contentUrl error, with the link %i error as its cause, when both reads fail', async (status, LinkError) => {
    const { fetch, calls } = routedFetch({ status, code: 'linkCode' }, { status: 403, code: 'accessDenied' });

    const error = await read(fetch).catch((err: unknown) => err);

    expect(calls).toHaveLength(2);
    expect(error).toBeInstanceOf(FileAccessError);
    expect(error).toMatchObject({ status: 403, details: 'accessDenied: Graph says 403.' });
    expect((error as Error).message).toMatch(new RegExp(`\\(service said: accessDenied: Graph says 403\\.\\)\\. The file's sharing link was also tried and failed \\(status ${status}, code linkCode\\); see cause\\.$`));
    expect((error as Error).cause).toBeInstanceOf(LinkError);
    expect((error as Error).cause).toMatchObject({ status, errorCode: 'linkCode' });
    for (const message of [(error as Error).message, ((error as Error).cause as Error).message]) {
      expect(message).not.toContain(LINK);
      expect(message).not.toContain('u!');
      expect(message).not.toContain(CONTENT_URL);
    }
  });

  it('keeps the contentUrl error\'s own type and retry advice', async () => {
    const { fetch } = routedFetch({ status: 404, code: 'itemNotFound' }, { status: 429, code: 'activityLimitReached', retryAfter: '30' });

    const error = await read(fetch).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileDownloadError);
    expect(error).toMatchObject({ reason: 'throttled', status: 429, retryAfter: '30' });
    expect((error as Error).cause).toMatchObject({ reason: 'notFound', status: 404 });
  });

  it('ends the contentUrl error\'s sentence before the suffix when it has no service text', async () => {
    const fetch: FileFetch = async (url) =>
      url === linkAddress
        ? new Response(JSON.stringify({ error: { code: 'itemNotFound' } }), { status: 404, headers: { 'content-type': 'application/json' } })
        : new Response(null, { status: 403 });

    const error = await read(fetch).catch((err: unknown) => err);

    expect((error as Error).message).toMatch(/may not exist\. The file's sharing link was also tried and failed \(status 404, code itemNotFound\); see cause\.$/);
  });

  it('leaves the code out of the suffix when the link read had none', async () => {
    const { fetch } = routedFetch({ status: 403 }, { status: 403, code: 'accessDenied' });

    const error = await read(fetch).catch((err: unknown) => err);

    expect((error as Error).message).toMatch(/The file's sharing link was also tried and failed \(status 403\); see cause\.$/);
  });

  it('throws the contentUrl read\'s own error, unchanged, when it gets no response', async () => {
    const failure = new TypeError('fetch failed');
    const { fetch } = routedFetch({ status: 403, code: 'accessDenied' }, failure);

    const error = await read(fetch).catch((err: unknown) => err);

    expect(error).toBe(failure);
    expect(failure.message).toBe('fetch failed');
    expect(failure.cause).toBeUndefined();
  });

  it.each([
    ['a 401', { status: 401, code: 'unauthenticated' }],
    ['a 429', { status: 429, code: 'activityLimitReached' }],
    ['a 500', { status: 500, code: 'generalException' }],
    ['a 409', { status: 409, code: 'conflict' }],
    ['no response', new TypeError('fetch failed')],
  ] as [string, Answer][])('does not fall back after %s', async (_, link) => {
    const { fetch, calls } = routedFetch(link, { status: 200 });
    const { log, warnings } = recordingLog();

    await expect(read(fetch, { log })).rejects.toBeDefined();

    expect(calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('surfaces a cancel while the link\'s error body is read, without falling back', async () => {
    const controller = new AbortController();
    const { fetch: answer, calls } = routedFetch({ status: 403, code: 'accessDenied' }, { status: 200 });
    const fetch: FileFetch = async (url, init) => {
      const response = await answer(url, init);
      controller.abort();
      return response;
    };
    const { log, warnings } = recordingLog();

    const error = await read(fetch, { log, signal: controller.signal }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(warnings).toEqual([]);
  });

  it('surfaces a cancel during the fallback\'s token request, after the warning, with one request', async () => {
    const controller = new AbortController();
    const { fetch, calls } = routedFetch({ status: 403, code: 'accessDenied' }, { status: 200 });
    const { log, warnings } = recordingLog();
    let tokens = 0;
    const credential: GraphCredential = {
      actor: 'agenticUser',
      token: async () => {
        tokens += 1;
        if (tokens === 2) {
          controller.abort();
        }
        return 'agent-token';
      },
    };

    const error = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), { fetch, credential, log, signal: controller.signal }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(warnings).toHaveLength(1);
  });

  it('surfaces a cancel during the contentUrl read as itself', async () => {
    const controller = new AbortController();
    const { fetch: answer } = routedFetch({ status: 403, code: 'accessDenied' }, { status: 403, code: 'accessDenied' });
    const fetch: FileFetch = async (url, init) => {
      const response = await answer(url, init);
      if (url === contentUrlAddress) {
        controller.abort();
      }
      return response;
    };

    const error = await read(fetch, { signal: controller.signal }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
  });

  it('falls back through the HTTP client too', async () => {
    const urls: string[] = [];
    const headers: Array<Record<string, unknown>> = [];
    const client = {
      get: async (url: string, config: { headers: Record<string, unknown> }) => {
        urls.push(url);
        headers.push(config.headers);
        const status = url === linkAddress ? 403 : 200;
        return {
          status,
          statusText: '',
          data: Readable.from([Buffer.from(status === 200 ? 'bytes' : '{"error":{"code":"accessDenied"}}')]),
          headers: { 'content-type': status === 200 ? 'application/pdf' : 'application/json' },
        };
      },
    } as unknown as HttpClient;

    const opened = await openFileStream(target({ downloadUrl: LINK, contentUrl: CONTENT_URL }), { httpClient: client, credential: agenticCredential });

    expect(urls).toEqual([linkAddress, contentUrlAddress]);
    expect(headers[1]['Prefer']).toBe('redeemSharingLink, useGraphUrl');
    expect(opened.sourceUrl).toBe(contentUrlAddress);
  });
});

describe('Graph\'s text on an agentic user\'s link read', () => {
  const LINK_WITH_QUERY = 'https://contoso-my.sharepoint.com/:b:/g/personal/a/EaBcDeF?e=xYz12';
  const LINK_PATH = 'https://contoso-my.sharepoint.com/:b:/g/personal/a/EaBcDeF';
  const linkAddress = `${GRAPH}/${encodeSharingUrl(LINK_WITH_QUERY)}/driveItem/content`;

  /** Graph answers the link read with `status` and the message, and the contentUrl read with `fallback`. */
  function graphSays(status: number, message: string, fallback = 200): FileFetch {
    return async (url) => {
      if (url !== linkAddress) {
        return fallback === 200
          ? new Response('bytes', { status: 200 })
          : new Response(JSON.stringify({ error: { code: 'accessDenied', message: 'Access denied' } }), { status: fallback, headers: { 'content-type': 'application/json' } });
      }
      return new Response(JSON.stringify({ error: { code: 'itemNotFound', message } }), { status, headers: { 'content-type': 'application/json' } });
    };
  }

  it.each([
    ['the link', `The Web application at ${LINK_WITH_QUERY} could not be found.`],
    ['the link without its query', `The Web application at ${LINK_PATH} could not be found.`],
    ['the link with its host in upper case', `The Web application at ${LINK_PATH.replace('contoso-my.sharepoint.com', 'CONTOSO-MY.SHAREPOINT.COM')} could not be found.`],
    ['the link with a port and a trailing slash', `The Web application at ${LINK_PATH.replace('.com/', '.com:443/')}/ could not be found.`],
    ['the link with escaped slashes', `The Web application at ${LINK_PATH.replace(/\//g, '\\/')} could not be found.`],
    ['the encoded link', `The share ${encodeSharingUrl(LINK_WITH_QUERY)} could not be found.`],
    ['the link cut off where the text was truncated', `${'x'.repeat(1940)} The Web application at ${LINK_WITH_QUERY} could not be found.`],
  ])('replaces %s in the details and the message', async (_, message) => {
    const error = await openFileStream(target({ downloadUrl: LINK_WITH_QUERY, contentUrl: CONTENT_URL }), {
      fetch: graphSays(404, message, 404),
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    const cause = (error as Error).cause as FileDownloadError;
    expect(cause).toBeInstanceOf(FileDownloadError);
    for (const text of [cause.details ?? '', cause.message, (error as Error).message]) {
      expect(text).not.toMatch(/EaBcDeF|xYz12|personal/i);
      expect(text).not.toContain(encodeSharingUrl(LINK_WITH_QUERY));
    }
    expect(cause.details).toContain('redacted');
  });

  it('drops an error code that isn\'t a plain identifier, everywhere the code would appear', async () => {
    const warnings: string[] = [];
    const log = { warn: (message: string) => warnings.push(message), debug: () => undefined } as unknown as ILogger;
    const code = `${encodeSharingUrl(LINK_WITH_QUERY)}\nforged`;
    const fetch: FileFetch = async () => new Response(JSON.stringify({ error: { code, message: 'Not found' } }), { status: 404, headers: { 'content-type': 'application/json' } });

    const error = await openFileStream(target({ downloadUrl: LINK_WITH_QUERY, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential, log }).catch((err: unknown) => err);

    const cause = (error as Error).cause as FileDownloadError;
    expect((error as FileDownloadError).errorCode).toBeUndefined();
    expect(cause.errorCode).toBeUndefined();
    for (const text of [(error as Error).message, cause.message, ...warnings]) {
      expect(text).not.toContain(', code ');
      expect(text).not.toContain('\n');
      expect(text).not.toContain(encodeSharingUrl(LINK_WITH_QUERY));
    }
    expect(warnings).toEqual([expect.stringContaining('(status 404)')]);
  });

  it.each([
    ['a plain code', 'item.Not_Found-1', true],
    ['a 64-character code', 'a'.repeat(64), true],
    ['a 65-character code', 'a'.repeat(65), false],
  ])('keeps %s only when it is identifier-shaped', async (_, code, kept) => {
    const warnings: string[] = [];
    const log = { warn: (message: string) => warnings.push(message), debug: () => undefined } as unknown as ILogger;
    const fetch: FileFetch = async () => new Response(JSON.stringify({ error: { code, message: 'Not found' } }), { status: 404, headers: { 'content-type': 'application/json' } });

    const error = await openFileStream(target({ downloadUrl: LINK_WITH_QUERY, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential, log }).catch((err: unknown) => err);

    const cause = (error as Error).cause as FileDownloadError;
    expect(cause.errorCode).toBe(kept ? code : undefined);
    for (const text of [cause.message.replace(/\(service said: .*\)/, ''), ...warnings]) {
      expect(text.includes(`code ${code}`)).toBe(kept);
    }
  });

  it('replaces the link in a 403\'s details too', async () => {
    const error = await openFileStream(target({ downloadUrl: LINK_WITH_QUERY, contentUrl: CONTENT_URL }), {
      fetch: graphSays(403, `The Web application at ${LINK_WITH_QUERY} could not be found.`, 403),
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    const cause = (error as Error).cause as FileAccessError;
    expect(cause).toBeInstanceOf(FileAccessError);
    expect(cause.details).toBe('itemNotFound: The Web application at redacted could not be found.');
  });

  /** The link read's error when Graph answers a read of `link` with a 404 and the message, and the contentUrl read with a 403. */
  async function linkReadErrorFor(link: string, message: string): Promise<FileDownloadError> {
    const fetch: FileFetch = async (url) => url.includes(encodeSharingUrl(link))
      ? new Response(JSON.stringify({ error: { code: 'itemNotFound', message } }), { status: 404, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ error: { code: 'accessDenied', message: 'Access denied' } }), { status: 403, headers: { 'content-type': 'application/json' } });
    const error = await openFileStream(target({ downloadUrl: link, contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);
    return (error as Error).cause as FileDownloadError;
  }

  it('replaces every copy of the link and of its encoded form', async () => {
    const encoded = encodeSharingUrl(LINK_WITH_QUERY);
    const cause = await linkReadErrorFor(LINK_WITH_QUERY, `${LINK_WITH_QUERY} and ${LINK_PATH} then ${encoded} and ${encoded} end`);

    expect(cause.details).toBe('itemNotFound: redacted and redacted then redacted and redacted end');
  });

  it('matches a host with regex characters as written, keeping a host it would otherwise match', async () => {
    const cause = await linkReadErrorFor('https://a(b).com/:b:/g/EaBcDeF', 'Not at https://a(b).com/:b:/g/EaBcDeF, see https://ab.com/keep.');

    expect(cause.details).toBe('itemNotFound: Not at redacted see https://ab.com/keep.');
  });

  it('keeps the typed error and the text when the link has no host', async () => {
    const cause = await linkReadErrorFor('https://', 'Not found at https://ab.com/keep.');

    expect(cause).toBeInstanceOf(FileDownloadError);
    expect(cause.details).toBe('itemNotFound: Not found at https://ab.com/keep.');
  });

  it('replaces the contentUrl in a contentUrl read\'s text', async () => {
    const message = `The Web application at ${CONTENT_URL} could not be found.`;
    const fetch: FileFetch = async () => new Response(JSON.stringify({ error: { code: 'itemNotFound', message } }), { status: 404, headers: { 'content-type': 'application/json' } });

    const error = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect((error as FileDownloadError).details).toBe('itemNotFound: The Web application at redacted could not be found.');
    expect((error as Error).message).not.toContain('report.pdf');
  });

  it('replaces a contentUrl whose file name has an apostrophe whole, as Graph echoes it', async () => {
    const contentUrl = 'https://contoso.sharepoint.com/personal/a/Documents/Bob\'s Q4 plan.docx';
    const message = 'The Web application at https://contoso.sharepoint.com/personal/a/Documents/Bob\'s%20Q4%20plan.docx could not be found.';
    const fetch: FileFetch = async () => new Response(JSON.stringify({ error: { code: 'accessDenied', message } }), { status: 404, headers: { 'content-type': 'application/json' } });

    const error = await openFileStream(target({ contentUrl }), { fetch, credential: agenticCredential }).catch((err: unknown) => err);

    expect((error as FileDownloadError).details).toBe('accessDenied: The Web application at redacted could not be found.');
  });

  it('replaces the contentUrl in the error thrown when the fallback also fails', async () => {
    const error = await openFileStream(target({ downloadUrl: LINK_WITH_QUERY, contentUrl: CONTENT_URL }), {
      fetch: async (url) => {
        const message = url === linkAddress ? 'Access denied' : `The Web application at ${CONTENT_URL} could not be found.`;
        return new Response(JSON.stringify({ error: { code: 'itemNotFound', message } }), { status: url === linkAddress ? 403 : 404, headers: { 'content-type': 'application/json' } });
      },
      credential: agenticCredential,
    }).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileDownloadError);
    expect((error as FileDownloadError).details).toBe('itemNotFound: The Web application at redacted could not be found.');
    expect((error as Error).message).not.toContain('report.pdf');
  });

  it('replaces an address on an IPv6 host', async () => {
    const cause = await linkReadErrorFor('https://[2001:db8::1]/:b:/g/EaBcDeF', 'Not at https://[2001:db8::1]/:b:/g/EaBcDeF here.');

    expect(cause.details).toBe('itemNotFound: Not at redacted here.');
  });
});
