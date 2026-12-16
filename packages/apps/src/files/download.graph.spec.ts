import https, { createServer as createHttpsServer } from 'https';
import { type AddressInfo } from 'net';

import forge from 'node-forge';

import { ConversationType } from '@microsoft/teams.api';
import { Client as HttpClient } from '@microsoft/teams.common';

import { selectFilesCredential } from '../files-credential';

import { collectStream, openFileStream, type FileFetch, type GraphCredential } from './download';
import { FileAccessError, FileCredentialError, FileScopeNotSupportedError, FileUrlExpiredError } from './errors';
import { encodeSharingUrl } from './graph-share';

const CONTENT_URL = 'https://contoso.sharepoint.com/personal/a/Documents/report.pdf';
const DOWNLOAD_URL = 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1';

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

function target(over: Partial<{ scope: ConversationType; downloadUrl: string; contentUrl: string }> = {}) {
  return { scope: 'personal' as ConversationType, ...over };
}

describe('graphShare fetch path', () => {
  it('resolves bytes through /shares when no downloadUrl is present', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    const opened = await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(`/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`);
    expect(opened.contentType).toBe('application/pdf');
  });

  it('asks Graph to return the bytes directly, in a Prefer header, on an Agentic User turn', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential });

    expect(calls[0].headers).toEqual({ Authorization: 'Bearer agent-token', Prefer: 'useGraphUrl' });
  });

  it('sends no Prefer header on an app turn\'s Graph read', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: appCredential });

    expect(calls[0].headers).toEqual({ Authorization: 'Bearer app-token' });
  });

  it('sends no Prefer header on a bot\'s download URL read', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ downloadUrl: DOWNLOAD_URL }), { fetch });

    expect(calls[0].url).toBe(DOWNLOAD_URL);
    expect(calls[0].headers?.['Prefer']).toBeUndefined();
  });

  it('addresses the sovereign host, with the API version, when the credential carries one', async () => {
    // The value the SDK derives is a host root, and the version is appended here rather than by a Graph client, so a mismatch produces a 404 that reads like a missing item.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const sovereign: GraphCredential = {
      actor: 'app',
      token: async () => 'app-token',
      baseUrlRoot: 'https://graph.microsoft.us',
    };

    await openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: sovereign });

    expect(calls[0].url.startsWith('https://graph.microsoft.us/v1.0/shares/')).toBe(true);
  });

  it('never sends Authorization on the pre-authorized path, even when a credential is available', async () => {
    // This URL carries its own credential and points at third-party storage, so a bot token must not ride along.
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

  it('reports a credential failure before making any request when no credential exists', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await expect(openFileStream(target({ contentUrl: CONTENT_URL }), { fetch })).rejects.toThrow(FileCredentialError);
    expect(calls).toHaveLength(0);
  });

  it('reports a credential failure before making any request when the token resolves empty', async () => {
    // The app has no consented Graph application permissions. Detectable without a round trip, so this surfaces as a named failure rather than an opaque Graph 401.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const empty: GraphCredential = { actor: 'app', token: async () => undefined };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: empty })
    ).rejects.toBeInstanceOf(FileCredentialError);
    expect(calls).toHaveLength(0);
  });

  it('carries the acquisition failure as the cause when the credential throws', async () => {
    // An acquisition that threw and an identity with no permissions both arrive here as "no token", but the fixes
    // differ: one is a transient or configuration fault, the other is a consent problem. The canned guidance names
    // consent, so without the cause a transient Entra failure reads as a permissions problem that is not there.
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
    });
    expect(calls).toHaveLength(0);
  });

  it('reports a credential failure for a token carrying no roles and no scopes, before any request', async () => {
    // Verified against real Graph 2026-08-26: an app-only token with an empty `roles` claim returns 401 generalException/spException, which is indistinguishable on the wire from a genuine denial but has a completely different fix. Reporting it as a refusal would send the developer to check file sharing when the real problem is that the app registration has no Graph permissions at all, so it is ruled out before the request instead.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ aud: 'https://graph.microsoft.com', roles: [] })).toString('base64url');
    const rolelessToken = `${header}.${payload}.sig`;

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), {
        fetch,
        credential: { actor: 'app', token: async () => rolelessToken },
      })
    ).rejects.toMatchObject({ name: 'FileCredentialError', actor: 'app' });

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
      credential: { actor: 'app', token: async () => `${header}.${payload}.sig` },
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
      credential: { actor: 'app', token: async () => 'not-a-jwt' },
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

  it('names the identity and carries the service message on a status it does not map', async () => {
    // A status outside 401/403 is not a typed reason, so the only diagnosis a caller gets is what the service said
    // and who was refused. An identity with no provisioned drive is the case that makes this matter, because Graph
    // answers the drive lookup rather than the sharing token and the message is the only thing that says so.
    const { fetch } = recordingFetch([
      {
        status: 404,
        body: JSON.stringify({ error: { code: 'ResourceNotFound', message: 'Unable to retrieve the mysite URL.' } }),
      },
    ]);

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agenticCredential })
    ).rejects.toThrow(/agenticUser.*404.*mysite/s);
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

  it('stays closed to an app credential, before any request', async () => {
    for (const scope of ['groupChat', 'channel']) {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      await expect(
        openFileStream(target({ scope, contentUrl: CONTENT_URL }), { fetch, credential: appCredential })
      ).rejects.toMatchObject({ constructor: FileScopeNotSupportedError, scope });
      expect(calls).toHaveLength(0);
    }
  });

  it('reports the scope, not a missing credential, when no credential exists', async () => {
    // In `personal` the same file fails as a credential problem. Here no identity could open the route, so naming a credential would send the reader after the wrong fix.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await expect(
      openFileStream(target({ scope: 'groupChat', contentUrl: CONTENT_URL }), { fetch })
    ).rejects.toBeInstanceOf(FileScopeNotSupportedError);
    expect(calls).toHaveLength(0);
  });

  it('keeps the scope error for a file carrying a downloadUrl on an app turn', async () => {
    // Graph is never substituted for a URL the platform supplied, and the pre-authorized route is unvalidated outside `personal`.
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await expect(
      openFileStream(target({ scope: 'groupChat', downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
        fetch,
        credential: appCredential,
      })
    ).rejects.toMatchObject({ constructor: FileScopeNotSupportedError, scope: 'groupChat' });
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
      openFileStream(target({ downloadUrl: DOWNLOAD_URL }), { fetch, credential: appCredential })
    ).rejects.toThrow(FileUrlExpiredError);

    expect(cancelled).toBe(true);
  });

  it('is terminal: it throws FileUrlExpiredError', async () => {
    const { fetch } = recordingFetch([{ status: 401 }]);

    await expect(
      openFileStream(target({ downloadUrl: DOWNLOAD_URL }), { fetch, credential: appCredential })
    ).rejects.toThrow(FileUrlExpiredError);
  });

  it('still throws FileUrlExpiredError when no credential exists', async () => {
    const { fetch } = recordingFetch([{ status: 401 }]);

    await expect(
      openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), { fetch })
    ).rejects.toThrow(FileUrlExpiredError);
  });

  it('throws FileUrlExpiredError, not a Graph error, when the app never adopted Graph', async () => {
    // The realistic shape of an existing bot: it has credentials and real payloads always carry a contentUrl. What it does not have is a consented Graph permission. Reporting access-denied here would name a consent this app never asked for and would silently stop matching any existing `catch (e instanceof FileUrlExpiredError)`.
    const { fetch, calls } = recordingFetch([{ status: 401 }]);
    const unconsented: GraphCredential = { actor: 'app', token: async () => undefined };

    await expect(
      openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), { fetch, credential: unconsented })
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

  it('points each actor at the remedy that actually applies to it', async () => {
    // An agent identity gets Graph scopes from its blueprint, so that arm links the agent permission model. The app arm deliberately has no doc link: no permission grant would change the outcome, so pointing at a permissions doc would advise a fix that does not work.
    const { fetch } = recordingFetch([{ status: 200 }]);
    const agentic: GraphCredential = { actor: 'agenticUser', token: async () => undefined };
    const app: GraphCredential = { actor: 'app', token: async () => undefined };

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: agentic })
    ).rejects.toThrow(/learn\.microsoft\.com\/entra\/agent-id/);

    await expect(
      openFileStream(target({ contentUrl: CONTENT_URL }), { fetch, credential: app })
    ).rejects.toThrow(/not supported via the SDK/);
  });

});

describe('a file carrying both a downloadUrl and a contentUrl', () => {
  it('fails with a credential error, before any request, for a recipient whose role is agenticUser but has no agentic IDs', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);
    const credential = selectFilesCredential({
      recipient: { role: 'agenticUser' },
      getAppGraphToken: async () => null,
      getAgenticGraphToken: async () => null,
    });

    await expect(
      openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), { fetch, credential })
    ).rejects.toMatchObject({ constructor: FileCredentialError, actor: 'agenticUser' });
    expect(calls).toHaveLength(0);
  });

  const instanceCredential: GraphCredential = { actor: 'agenticUser', token: async () => undefined, agenticAppInstance: true };

  it('reads a contentUrl-only file in group chat and channel through Graph on an agentic app instance turn, with no Prefer header', async () => {
    for (const scope of ['groupChat', 'channel'] as ConversationType[]) {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      await openFileStream(target({ scope, contentUrl: CONTENT_URL }), {
        fetch,
        credential: { ...agenticCredential, agenticAppInstance: true },
      });

      expect(calls).toEqual([
        {
          url: expect.stringContaining(`/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`),
          authorization: 'Bearer agent-token',
          headers: { Authorization: 'Bearer agent-token' },
        },
      ]);
    }
  });

  it('reads it from the downloadUrl on an agentic app instance turn, without a token or a Prefer header, and never goes to Graph', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
      fetch,
      credential: instanceCredential,
    });

    expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: undefined, headers: undefined }]);
  });

  it('reads it through Graph on an Agentic User turn, in every scope that turn supports, and never requests the downloadUrl', async () => {
    for (const scope of ['personal', 'groupChat', 'channel'] as ConversationType[]) {
      const { fetch, calls } = recordingFetch([{ status: 200 }]);

      await openFileStream(target({ scope, downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
        fetch,
        credential: agenticCredential,
      });

      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain(`/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`);
      expect(calls[0].authorization).toBe('Bearer agent-token');
    }
  });

  it('reads the downloadUrl directly on an app turn, with no Prefer header', async () => {
    const { fetch, calls } = recordingFetch([{ status: 200 }]);

    await openFileStream(target({ downloadUrl: DOWNLOAD_URL, contentUrl: CONTENT_URL }), {
      fetch,
      credential: appCredential,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(DOWNLOAD_URL);
    expect(calls[0].headers?.['Prefer']).toBeUndefined();
  });

  it('fails on an Agentic User turn when the file has no contentUrl, before any request', async () => {
    for (const scope of ['personal', 'groupChat', 'channel'] as ConversationType[]) {
      for (const downloadUrl of [DOWNLOAD_URL, undefined]) {
        const { fetch, calls } = recordingFetch([{ status: 200 }]);

        await expect(
          openFileStream(target({ scope, downloadUrl }), { fetch, credential: agenticCredential })
        ).rejects.toThrow('cannot download file: no content URL is available');
        expect(calls).toHaveLength(0);
      }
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
      const opened = await openFileStream(target({ contentUrl: CONTENT_URL }), {
        httpClient: new HttpClient(),
        credential: { ...agenticCredential, baseUrlRoot: graph.root },
      });

      expect(Buffer.from(await collectStream(opened.stream)).toString()).toBe('bytes');
      expect(seen).toEqual([
        { url: `/v1.0/shares/${encodeSharingUrl(CONTENT_URL)}/driveItem/content`, authorization: 'Bearer agent-token', prefer: 'useGraphUrl' },
        { url: '/v1.0/drives/b!1/items/01/content', authorization: 'Bearer agent-token', prefer: 'useGraphUrl' },
      ]);
    } finally {
      graph.close();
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
