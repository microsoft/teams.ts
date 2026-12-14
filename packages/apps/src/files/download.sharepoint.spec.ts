import { createServer as createHttpServer } from 'http';
import { createServer, type AddressInfo } from 'net';
import { inspect } from 'util';

import { SpanKind, type Span, type Tracer } from '@opentelemetry/api';
import { getAdapter, isCancel } from 'axios';

import { ConversationType } from '@microsoft/teams.api';
import { Client as HttpClient, type ILogger, type LogLevel, type Middleware, type RequestConfig } from '@microsoft/teams.common';

import { APP_SPAN_NAMES } from '../diagnostics/constants';
import {
  getTeamsBotApplicationTracer,
  recordTeamsBotApplicationException,
  recordTeamsBotFilesDownloadRequest,
} from '../diagnostics/helpers';

import {
  ClientSecretSharePointTokenError,
  openFileStream,
  type FileFetch,
  type OpenFileStreamOptions,
  type SharePointCredential,
} from './download';
import {
  FileAccessError,
  FileDownloadError,
  type FileDownloadReason,
  FileError,
  FileSharePointTokenError,
  type FileSharePointTokenReason,
  FileUrlExpiredError,
} from './errors';

jest.mock('../diagnostics/helpers', () => ({
  ...jest.requireActual('../diagnostics/helpers'),
  getTeamsBotApplicationTracer: jest.fn(),
  recordTeamsBotApplicationException: jest.fn(),
  recordTeamsBotFilesDownloadRequest: jest.fn(),
}));

const DOWNLOAD_URL = 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1';
/** Only a pre-authorized URL is sent without a SharePoint token. */
const PRE_AUTHORIZED_URL = 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1&tempauth=not-a-real-tempauth';
const SCOPE = 'https://contoso.sharepoint.com/.default';

/** A JWT-shaped SharePoint token. Only its `aud` claim is read. */
const SP_TOKEN = `e30.${Buffer.from(JSON.stringify({ aud: '00000003-0000-0ff1-ce00-000000000000' })).toString('base64url')}.sig`;

/** Records every request the dispatcher makes, so the number of requests and the header each one carried are observable. */
function recordingFetch(status = 200) {
  const calls: Array<{ url: string; authorization?: string; prefer?: string }> = [];

  const fetch: FileFetch = async (url, init) => {
    calls.push({ url, authorization: init?.headers?.['Authorization'], prefer: init?.headers?.['Prefer'] });
    return new Response(status === 200 ? 'bytes' : null, { status });
  };

  return { fetch, calls };
}

/** Keeps what each level was given, so a test can read every level, not only the ones the code is expected to use. */
function logger() {
  const levels: Record<LogLevel, string[]> = { error: [], warn: [], info: [], debug: [], trace: [] };
  const record = (level: LogLevel) => (...msg: unknown[]) => levels[level].push(msg.join(' '));
  const log: ILogger = {
    error: record('error'),
    warn: record('warn'),
    info: record('info'),
    debug: record('debug'),
    trace: record('trace'),
    log: (level, ...msg) => record(level)(...msg),
    child: () => log,
  };
  return { ...levels, log };
}

function target(tenantId?: string, downloadUrl = DOWNLOAD_URL) {
  return { scope: 'personal' as ConversationType, downloadUrl, tenantId };
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * A pre-authorized download URL that expires `msFromNow` from now, with a synthetic value holding only an `exp` claim.
 *
 * Relative to the real clock, because the download reads the expiry against it.
 */
function urlExpiringIn(msFromNow: number) {
  const claims = { exp: Math.floor((Date.now() + msFromNow) / 1000) };
  return `${DOWNLOAD_URL}&tempauth=x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`;
}

/** As {@link urlExpiringIn}, with `exp` a digit-only string and the parameter named `param`. */
function preAuthorizedUrlExpiringIn(msFromNow: number, param = 'tempauth') {
  const claims = { exp: String(Math.floor((Date.now() + msFromNow) / 1000)) };
  return `${DOWNLOAD_URL}&${param}=x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.x`;
}

/** Answers every request with `status`, and tracks whether the response body was read or released unread. */
function respondingFetch(status: number, init: { headers?: Record<string, string>; body?: string } = {}) {
  const calls: Array<{ url: string; authorization?: string }> = [];
  const body = { read: false, released: false };

  const fetch: FileFetch = async (url, request) => {
    calls.push({ url, authorization: request?.headers?.['Authorization'] });
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          body.read = true;
          controller.enqueue(new TextEncoder().encode(init.body ?? ''));
          controller.close();
        },
        cancel() {
          body.released = true;
        },
      },
      // Pulled only when something reads it, so an unread body stays unread.
      { highWaterMark: 0 }
    );
    return new Response(stream, { status, headers: init.headers });
  };

  return { fetch, calls, body };
}

/** SharePoint's 401 to a URL it refuses: an HTML page with no error code. */
const HTML = { 'content-type': 'text/html; charset=utf-8' };
const JSON_TYPE = { 'content-type': 'application/json; odata.metadata=minimal' };

describe('personal download URL with a SharePoint credential', () => {
  const startActiveSpan = jest.fn();
  const tracer = { startActiveSpan } as unknown as Tracer;
  let spans: Array<{ name: string; options: any; span: Span }>;

  beforeEach(() => {
    spans = [];
    jest.clearAllMocks();
    jest.mocked(getTeamsBotApplicationTracer).mockReturnValue(tracer);
    startActiveSpan.mockImplementation((name: string, options: unknown, callback: (span: Span) => unknown) => {
      const span = {
        recordException: jest.fn(),
        setStatus: jest.fn(),
        setAttribute: jest.fn(),
        setAttributes: jest.fn(),
        end: jest.fn(),
      } as unknown as Span;
      spans.push({ name, options, span });
      return callback(span);
    });
  });

  /** The span the token request opens inside the download's own span. */
  const authOutbound = () => {
    expect(spans.map((s) => s.name)).toEqual([APP_SPAN_NAMES.filesDownload, APP_SPAN_NAMES.authOutbound]);
    return spans[1];
  };

  it('sends the bot\'s app-only token, scoped to the URL\'s origin, acquired in the attachment\'s tenant', async () => {
    const { fetch, calls } = recordingFetch();
    const token = jest.fn(async () => SP_TOKEN);
    const { debug, log } = logger();
    const sharePointCredential: SharePointCredential = { conversationTenantId: 'conversation-tenant', token };

    await openFileStream(target('file-tenant'), { fetch, log, sharePointCredential });

    expect(token).toHaveBeenCalledWith(SCOPE, 'file-tenant');
    expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: `Bearer ${SP_TOKEN}` }]);
    expect(calls[0].prefer).toBeUndefined();
    expect(debug).toContain(`sending an app-only SharePoint token for '${SCOPE}'`);
  });

  it.each([
    ['https://Contoso.SharePoint.com:443/personal/a/file.txt', 'https://contoso.sharepoint.com/.default'],
    ['https://contoso.sharepoint.com:8443/personal/a/file.txt', 'https://contoso.sharepoint.com:8443/.default'],
  ])('scopes the token for %s to %s', async (downloadUrl, scope) => {
    const { fetch } = recordingFetch();
    const token = jest.fn(async () => SP_TOKEN);

    await openFileStream(target('file-tenant', downloadUrl), { fetch, sharePointCredential: { token } });

    expect(token).toHaveBeenCalledWith(scope, 'file-tenant');
  });

  it('records the acquisition as an app-only auth.outbound client span inside the download\'s span', async () => {
    const { fetch } = recordingFetch();

    await openFileStream(target('file-tenant'), {
      fetch,
      sharePointCredential: { kind: 'certificate', token: async () => SP_TOKEN },
    });

    const { options, span } = authOutbound();
    expect(options).toEqual({
      kind: SpanKind.CLIENT,
      attributes: {
        'auth.flow': 'app_only',
        'auth.credential.use': 'sharepoint',
        'auth.credential.kind': 'certificate',
        'auth.scope': SCOPE,
        'auth.tenant.source': 'attachment',
      },
    });
    expect(span.setAttribute).toHaveBeenCalledWith('auth.token.result', 'acquired');
    expect(spans.map((s) => jest.mocked(s.span.end).mock.calls.length)).toEqual([1, 1]);
    expect(recordTeamsBotApplicationException).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])('uses the conversation tenant when the attachment\'s tenantId is %p', async (tenantId) => {
    const { fetch, calls } = recordingFetch();
    const token = jest.fn(async () => SP_TOKEN);
    const { debug, log } = logger();

    await openFileStream(target(tenantId), {
      fetch,
      log,
      sharePointCredential: { conversationTenantId: 'conversation-tenant', token },
    });

    expect(token).toHaveBeenCalledWith(SCOPE, 'conversation-tenant');
    expect(calls[0].authorization).toBe(`Bearer ${SP_TOKEN}`);
    expect(debug).toContain('no tenantId on the file attachment; using the conversation tenant \'conversation-tenant\'');
  });

  it('sends a pre-authorized URL without a token when neither the attachment nor the conversation has a tenant', async () => {
    const { fetch, calls } = recordingFetch();
    const token = jest.fn(async () => SP_TOKEN);
    const { debug, log } = logger();

    await openFileStream(target(undefined, PRE_AUTHORIZED_URL), { fetch, log, sharePointCredential: { token } });

    expect(token).not.toHaveBeenCalled();
    expect(spans.map((s) => s.name)).toEqual([APP_SPAN_NAMES.filesDownload]);
    expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
    expect(debug).toContain('no tenantId on the file attachment or the conversation, so no SharePoint token was requested');
    expect(debug).toContain('no SharePoint token, so the pre-authorized download URL is sent without one');
  });

  it('sends a pre-authorized URL without a token when acquisition fails, as it does for a bot with no service principal in the tenant', async () => {
    const { fetch, calls } = recordingFetch();
    const failure = new Error('AADSTS7000229: The client application is missing service principal in the tenant.');
    const { debug, warn, log } = logger();

    const opened = await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), {
      fetch,
      log,
      sharePointCredential: { token: async () => { throw failure; } },
    });

    expect(opened.sourceUrl).toBe(PRE_AUTHORIZED_URL);
    expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
    // The token manager warns once; each download only logs at debug.
    expect(debug).toContain(`could not acquire a SharePoint token: ${failure.message}`);
    expect(debug).toContain('no SharePoint token, so the pre-authorized download URL is sent without one');
    expect(warn).toEqual([]);
    const { span } = authOutbound();
    expect(span.setAttribute).toHaveBeenCalledWith('auth.token.result', 'failed');
    expect(span.setAttribute).toHaveBeenCalledWith('auth.error.code', 'AADSTS7000229');
    expect(recordTeamsBotApplicationException).toHaveBeenCalledWith(span, failure);
    expect(span.end).toHaveBeenCalled();
  });

  it.each([undefined, ''])('sends a pre-authorized URL without a token when the provider returns %p', async (value) => {
    const { fetch, calls } = recordingFetch();
    const { debug, log } = logger();

    await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), { fetch, log, sharePointCredential: { token: async () => value } });

    expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
    expect(debug).toContain('no SharePoint token was returned');
    expect(debug).toContain('no SharePoint token, so the pre-authorized download URL is sent without one');
  });

  it('sends a pre-authorized URL without a token when the bot has no SharePoint credential', async () => {
    const { fetch, calls } = recordingFetch();

    await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), { fetch });

    expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
  });

  it('sends a URL whose pre-authorizing parameter is in another case without a token', async () => {
    const url = `${DOWNLOAD_URL}&TempAuth=not-a-real-tempauth`;
    const { fetch, calls } = recordingFetch();

    await openFileStream(target('file-tenant', url), { fetch });

    expect(calls).toEqual([{ url, authorization: undefined }]);
    expect(spans[0].span.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({ 'files.download.url.pre_authorized': true, 'files.download.stopped': false })
    );
  });

  it('sends a pre-authorized URL without the token function\'s token when it was issued for a client secret', async () => {
    const { fetch, calls } = recordingFetch();
    const { debug, warn, log } = logger();

    await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), {
      fetch,
      log,
      sharePointCredential: { token: async () => { throw new ClientSecretSharePointTokenError(); } },
    });

    expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
    expect(debug).toContain('the SharePoint token was issued for a client secret, so it isn\'t sent');
    // The token manager warns once; each download only logs at debug.
    expect(warn).toEqual([]);
    expect(spans[0].span.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({ 'files.download.token': 'not_sent', 'files.download.no_token_reason': 'client_secret_token' })
    );
    expect(recordTeamsBotApplicationException).not.toHaveBeenCalled();
  });

  it('still fetches a pre-authorized URL without a token for an unexpected activity, and records why', async () => {
    const { fetch, calls } = recordingFetch();

    await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), { fetch, teamsTurn: false });

    expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
    expect(spans[0].span.setAttributes).toHaveBeenCalledWith(
      expect.objectContaining({
        'files.download.token': 'not_sent',
        'files.download.no_token_reason': 'unexpected_activity',
        'files.download.stopped': false,
      })
    );
  });

  describe('a token whose audience is checked before it\'s sent', () => {
    const jwt = (claims: object) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
    const GRAPH_TOKEN = jwt({ aud: 'https://graph.microsoft.com' });

    it('is never sent when it isn\'t for SharePoint, and the token request isn\'t counted as failed', async () => {
      const { fetch, calls } = recordingFetch();

      const error = await openFileStream(target('file-tenant', 'https://graph.microsoft.com/v1.0/me/drive/root/content'), {
        fetch,
        sharePointCredential: { token: async () => GRAPH_TOKEN },
      }).catch((err: unknown) => err);

      expect(error).toMatchObject({ reason: 'unexpectedActivity' });
      expect(calls).toEqual([]);
      expect(authOutbound().span.setAttribute).toHaveBeenCalledWith('auth.token.result', 'none');
    });

    it('isn\'t sent with a pre-authorized URL when it isn\'t for SharePoint', async () => {
      const { fetch, calls } = recordingFetch();

      await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), { fetch, sharePointCredential: { token: async () => GRAPH_TOKEN } });

      expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
    });

    it.each([
      '00000003-0000-0FF1-CE00-000000000000',
      '00000003-0000-0ff1-ce00-000000000000/contoso.sharepoint.com@file-tenant',
      'https://contoso.sharepoint.com',
      'https://CONTOSO.sharepoint.com/',
    ])('is sent when its audience is %s', async (aud) => {
      const { fetch, calls } = recordingFetch();
      const token = jwt({ aud });

      await openFileStream(target('file-tenant'), { fetch, sharePointCredential: { token: async () => token } });

      expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: `Bearer ${token}` }]);
    });

    it.each(['not-a-jwt', 'a.!!!.c', jwt({ sub: 'x' })])('isn\'t sent, and fails as a credential failure, when %s can\'t be read', async (token) => {
      const { fetch, calls } = recordingFetch();

      const error = await openFileStream(target('file-tenant'), { fetch, sharePointCredential: { token: async () => token } }).catch(
        (err: unknown) => err
      );

      expect(error).toMatchObject({ reason: 'credentialFailed' });
      expect((error as FileSharePointTokenError).cause).toBeInstanceOf(Error);
      expect(calls).toEqual([]);
      const { span } = authOutbound();
      expect(span.setAttribute).toHaveBeenCalledWith('auth.token.result', 'failed');
      expect(recordTeamsBotApplicationException).toHaveBeenCalledWith(span, (error as FileSharePointTokenError).cause);
    });
  });

  describe('a download URL that isn\'t pre-authorized, with no token', () => {
    const NO_CREDENTIAL: SharePointCredential = { kind: 'none', token: async () => SP_TOKEN };
    const failure = new Error('AADSTS7000229: The client application is missing service principal in the tenant.');

    const GRAPH_TOKEN = `e30.${Buffer.from(JSON.stringify({ aud: 'https://graph.microsoft.com' })).toString('base64url')}.sig`;

    it.each<[string, OpenFileStreamOptions, string | undefined, FileSharePointTokenReason, string, string, unknown]>([
      [
        'the bot has no certificate, federated identity credential or managed identity',
        { sharePointCredential: NO_CREDENTIAL },
        'file-tenant',
        'noCredential',
        'cannot download file: the bot has no certificate, federated identity credential or managed identity for downloads',
        'no_credential',
        undefined,
      ],
      [
        'no SharePoint credential was passed on a Teams turn',
        {},
        'file-tenant',
        'noCredential',
        'cannot download file: no SharePoint credential was passed',
        'no_credential',
        undefined,
      ],
      [
        'the token request fails',
        { sharePointCredential: { token: async () => { throw failure; } } },
        'file-tenant',
        'credentialFailed',
        'cannot download file: couldn\'t get a SharePoint token; see cause',
        'credential_failed',
        failure,
      ],
      [
        'the token request returns nothing',
        { sharePointCredential: { token: async () => undefined } },
        'file-tenant',
        'credentialFailed',
        'cannot download file: couldn\'t get a SharePoint token; see cause',
        'credential_failed',
        new Error('the token request returned no token'),
      ],
      [
        'the token function\'s token was issued for a client secret',
        { sharePointCredential: { token: async () => { throw new ClientSecretSharePointTokenError(); } } },
        'file-tenant',
        'clientSecretToken',
        'cannot download file: the token option returned a client-secret token, which SharePoint doesn\'t accept for downloads',
        'client_secret_token',
        undefined,
      ],
      [
        'the activity isn\'t from Teams',
        { teamsTurn: false },
        'file-tenant',
        'unexpectedActivity',
        'cannot download file: unexpected activity: not from Teams',
        'unexpected_activity',
        undefined,
      ],
      [
        'the token shows the download URL isn\'t on SharePoint or OneDrive',
        { sharePointCredential: { token: async () => GRAPH_TOKEN } },
        'file-tenant',
        'unexpectedActivity',
        'cannot download file: unexpected activity: the download URL isn\'t on SharePoint or OneDrive',
        'unexpected_activity',
        undefined,
      ],
      [
        'neither the attachment nor the conversation has a tenant',
        { sharePointCredential: { token: async () => SP_TOKEN } },
        undefined,
        'unexpectedActivity',
        'cannot download file: unexpected activity: no tenant ID',
        'unexpected_activity',
        undefined,
      ],
      [
        'the agentic recipient has no agentic app ID',
        { agenticTurn: true },
        'file-tenant',
        'unexpectedActivity',
        'cannot download file: unexpected activity: agentic recipient has no agentic app ID',
        'unexpected_activity',
        undefined,
      ],
    ])('is stopped without a request when %s', async (_case, options, tenantId, reason, message, attribute, cause) => {
      const { fetch, calls } = recordingFetch();

      const error = await openFileStream(target(tenantId), { fetch, ...options }).catch((err: unknown) => err);

      expect(error).toBeInstanceOf(FileSharePointTokenError);
      expect(error).toMatchObject({ name: 'FileSharePointTokenError', reason, message });
      expect((error as Error).stack).toContain(message);
      expect((error as FileSharePointTokenError).cause).toEqual(cause);
      expect(calls).toEqual([]);
      expect(spans[0].span.setAttributes).toHaveBeenCalledWith(
        expect.objectContaining({
          'files.download.token': 'not_sent',
          'files.download.no_token_reason': attribute,
          'files.download.stopped': true,
        })
      );
    });

    it('records a stopped download with its no-token reason on the span and in the requests counter', async () => {
      const { fetch } = recordingFetch();
      const sharePointCredential: SharePointCredential = {
        kind: 'token_function',
        token: async () => { throw new ClientSecretSharePointTokenError(); },
      };

      await openFileStream(target('file-tenant'), { fetch, sharePointCredential }).catch(() => undefined);

      const expected = {
        'files.download.token': 'not_sent',
        'files.download.url.pre_authorized': false,
        'files.download.stopped': true,
        'files.download.no_token_reason': 'client_secret_token',
        'auth.credential.kind': 'token_function',
      };
      expect(spans[0].span.setAttributes).toHaveBeenCalledWith(expected);
      expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledWith(expected);
      // Not a failed token request: the credential gave a client secret's token, which isn't sent.
      expect(authOutbound().span.setAttribute).toHaveBeenCalledWith('auth.token.result', 'none');
      expect(recordTeamsBotApplicationException).toHaveBeenCalledTimes(1);
      expect(recordTeamsBotApplicationException).toHaveBeenCalledWith(spans[0].span, expect.any(FileSharePointTokenError));
    });

    it('is stopped when the pre-authorizing parameter is in its path rather than its query', async () => {
      const { fetch, calls } = recordingFetch();
      const url = 'https://contoso.sharepoint.com/personal/a/tempauth=abc/file.txt';

      await expect(openFileStream(target('file-tenant', url), { fetch })).rejects.toBeInstanceOf(FileSharePointTokenError);
      expect(calls).toEqual([]);
    });

    it('is stopped, not thrown as a URL error, when the URL can\'t be parsed', async () => {
      const { fetch, calls } = recordingFetch();

      const error = await openFileStream(target('file-tenant', 'https://contoso sharepoint.com/file.txt?tempauth=abc'), {
        fetch,
        sharePointCredential: NO_CREDENTIAL,
      }).catch((err: unknown) => err);

      expect(error).toMatchObject({ name: 'FileSharePointTokenError', reason: 'noCredential' });
      expect(calls).toEqual([]);
    });

    it('throws the abort, not a SharePoint token error, when the caller aborts while the token request fails', async () => {
      const { fetch, calls } = recordingFetch();
      const controller = new AbortController();
      const token = jest.fn(async () => {
        controller.abort();
        throw failure;
      });

      const error = await openFileStream(target('file-tenant'), {
        fetch,
        signal: controller.signal,
        sharePointCredential: { token },
      }).catch((err: unknown) => err);

      expect(error).not.toBeInstanceOf(FileSharePointTokenError);
      expect(isCancel(error)).toBe(true);
      expect(calls).toEqual([]);
    });
  });

  it('does not send the request when the caller aborts while the token is acquired', async () => {
    const { fetch, calls } = recordingFetch();
    const controller = new AbortController();
    const token = jest.fn(async () => {
      controller.abort();
      return SP_TOKEN;
    });

    const attempt = openFileStream(target('file-tenant'), { fetch, signal: controller.signal, sharePointCredential: { token } });

    await expect(attempt).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it('throws the cancel error without waiting for a token that is still being acquired', async () => {
    const { fetch, calls } = recordingFetch();
    const controller = new AbortController();
    let finishToken!: (token: string) => void;
    const token = jest.fn(() => new Promise<string>((resolve) => (finishToken = resolve)));

    const attempt = openFileStream(target('file-tenant'), { fetch, signal: controller.signal, sharePointCredential: { token } })
      .catch((err: unknown) => err);
    await new Promise(setImmediate);
    controller.abort();

    const error = await attempt;
    expect(isCancel(error)).toBe(true);
    expect(error).toMatchObject({ name: 'CanceledError' });
    expect(calls).toEqual([]);

    // The token request finishes later and the abandoned result goes nowhere.
    finishToken(SP_TOKEN);
    await new Promise(setImmediate);
    expect(calls).toEqual([]);
  });

  it('throws the HTTP client\'s cancel error, and requests no token, when the caller has already aborted', async () => {
    const { fetch, calls } = recordingFetch();
    const controller = new AbortController();
    controller.abort();
    const token = jest.fn(async () => SP_TOKEN);

    const error = await openFileStream(target('file-tenant'), { fetch, signal: controller.signal, sharePointCredential: { token } })
      .catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
    expect(error).toMatchObject({ name: 'CanceledError' });
    expect(token).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(spans.map((s) => s.name)).toEqual([APP_SPAN_NAMES.filesDownload]);
    expect(recordTeamsBotFilesDownloadRequest).not.toHaveBeenCalled();
  });

  it.each([401, 403])('raises FileUrlExpiredError on a %i for an expired URL without retrying, even though a token was sent', async (status) => {
    const { fetch, calls } = recordingFetch(status);
    const url = urlExpiringIn(-HOUR);

    const attempt = openFileStream(target('file-tenant', url), { fetch, sharePointCredential: { token: async () => SP_TOKEN } });

    await expect(attempt).rejects.toBeInstanceOf(FileUrlExpiredError);
    await expect(attempt).rejects.toMatchObject({ reason: 'firstFetch' });
    expect(calls).toEqual([{ url, authorization: `Bearer ${SP_TOKEN}` }]);
  });

  describe('a request that gets a status that isn\'t a success', () => {
    const withToken: OpenFileStreamOptions = { sharePointCredential: { token: async () => SP_TOKEN } };

    const download = (url: string, fetch: FileFetch, options: OpenFileStreamOptions = {}) =>
      openFileStream(target('file-tenant', url), { fetch, ...withToken, ...options }).catch((err: unknown) => err);

    /** What the download span was given last. The requests counter is given the same attributes. */
    const recorded = () => {
      const calls = jest.mocked(spans[0].span.setAttributes).mock.calls;
      const attributes = calls[calls.length - 1][0];
      expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledTimes(1);
      expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledWith(attributes);
      return attributes;
    };

    it.each<[number, string, number]>([
      [401, 'an hour', HOUR],
      [403, 'an hour', HOUR],
      [401, '4 minutes', 4 * MINUTE],
    ])('throws FileAccessError as the app on a %i when the URL expires %s from now, without reading an HTML body', async (status, _when, msFromNow) => {
      const url = urlExpiringIn(msFromNow);
      const { fetch, calls, body } = respondingFetch(status, { headers: HTML, body: '<html><body>Access denied</body></html>' });

      const error = await download(url, fetch);

      expect(error).toBeInstanceOf(FileAccessError);
      expect(error).toBeInstanceOf(FileError);
      expect(error).not.toBeInstanceOf(FileUrlExpiredError);
      expect(error).toMatchObject({ name: 'FileAccessError', status, actor: 'app' });
      expect((error as FileAccessError).errorCode).toBeUndefined();
      expect((error as FileAccessError).details).toBeUndefined();
      expect((error as Error).message).toBe(
        `cannot download file: SharePoint refused the request for the app (status ${status}). The download URL hasn't expired, so sending the file again likely won't help.`
      );
      // One request, never retried.
      expect(calls).toEqual([{ url, authorization: `Bearer ${SP_TOKEN}` }]);
      expect(body).toEqual({ read: false, released: true });
      expect(recorded()).toMatchObject({
        'files.download.url.expired': 'false',
        'files.download.error_reason': 'refused',
        'http.response.status_code': status,
      });
      expect(spans[0].span.setAttribute).not.toHaveBeenCalledWith('files.download.error_code', expect.anything());
    });

    it.each<[string, number]>([
      ['passed an hour ago', -HOUR],
      ['passed a minute ago', -MINUTE],
    ])('throws FileUrlExpiredError on a 401 when the URL\'s expiry %s', async (_when, msFromNow) => {
      const { fetch } = respondingFetch(401, { headers: HTML });

      const error = await download(urlExpiringIn(msFromNow), fetch);

      expect(error).toBeInstanceOf(FileUrlExpiredError);
      expect(error).toMatchObject({ reason: 'firstFetch' });
      expect(recorded()).toMatchObject({ 'files.download.url.expired': 'true', 'files.download.error_reason': 'expired' });
    });

    it.each([
      ['has no expiry', DOWNLOAD_URL],
      ['has an expiry that can\'t be read', `${DOWNLOAD_URL}&tempauth=x.y.z`],
      ['has an expiry whose claims have no exp', `${DOWNLOAD_URL}&tempauth=x.${Buffer.from('{"other":"x"}').toString('base64url')}.x`],
    ])('throws FileAccessError as the app on a 403 when the URL %s, as it isn\'t known to have expired, and records the expiry as unknown', async (_case, url) => {
      const { fetch } = respondingFetch(403, { headers: HTML });

      const error = await download(url, fetch);

      expect(error).toBeInstanceOf(FileAccessError);
      expect(error).not.toBeInstanceOf(FileUrlExpiredError);
      expect(error).toMatchObject({ status: 403, actor: 'app' });
      expect((error as Error).message).toBe(
        'cannot download file: SharePoint refused the request for the app (status 403). The download URL\'s expiry couldn\'t be read, so it isn\'t known to have expired. If the file wasn\'t sent recently, it may have to be sent again.'
      );
      expect(recorded()).toMatchObject({ 'files.download.url.expired': 'unknown', 'files.download.error_reason': 'refused' });
    });

    describe('an expiry in a shape the decoder has to work around', () => {
      const encode = (value: unknown, encoding: BufferEncoding = 'base64url') =>
        Buffer.from(JSON.stringify(value)).toString(encoding);
      const anHourFromNow = () => Math.floor((Date.now() + HOUR) / 1000);

      it.each<[string, () => string]>([
        ['an exp held as a digit-only string', () => `x.${encode({ exp: String(anHourFromNow()) })}.x`],
        ['an array segment before the claims', () => `${encode(['exp'])}.${encode({ exp: anHourFromNow() })}.x`],
        [
          'a + that query parsing turned into a space',
          () => {
            const segment = encode({ exp: anHourFromNow(), pad: '~~~???' }, 'base64');
            expect(segment).toContain('+');
            return `x.${segment}.x`;
          },
        ],
      ])('reads %s, so a 401 on a URL that expires an hour from now is refused', async (_shape, expiry) => {
        // Left unencoded, so a `+` arrives as a space.
        const url = `${DOWNLOAD_URL}&tempauth=${expiry()}`;
        const { fetch } = respondingFetch(401, { headers: HTML });

        const error = await download(url, fetch);

        expect(error).toMatchObject({ name: 'FileAccessError', status: 401, actor: 'app' });
        expect(recorded()).toMatchObject({ 'files.download.url.expired': 'false' });
      });
    });

    describe('a pre-authorized URL', () => {
      it.each<[number, string, string]>([
        [401, 'tempauth', 'an hour'],
        [403, 'tempauth', 'an hour'],
        [401, 'TempAuth', 'an hour'],
      ])('throws FileAccessError as the app on a %i when its %s grant expires %s from now', async (status, param) => {
        const { fetch } = respondingFetch(status, { headers: HTML });

        const error = await download(preAuthorizedUrlExpiringIn(HOUR, param), fetch);

        expect(error).toBeInstanceOf(FileAccessError);
        expect(error).toMatchObject({ status, actor: 'app' });
        expect(recorded()).toMatchObject({
          'files.download.url.pre_authorized': true,
          'files.download.url.expired': 'false',
          'files.download.error_reason': 'refused',
        });
      });

      it.each<[string, number]>([
        ['passed an hour ago', -HOUR],
        ['passed a minute ago', -MINUTE],
      ])('throws FileUrlExpiredError on a 401 when its grant\'s expiry %s', async (_when, msFromNow) => {
        const { fetch } = respondingFetch(401, { headers: HTML });

        const error = await download(preAuthorizedUrlExpiringIn(msFromNow), fetch);

        expect(error).toMatchObject({ name: 'FileUrlExpiredError', reason: 'firstFetch' });
        expect(recorded()).toMatchObject({
          'files.download.url.pre_authorized': true,
          'files.download.url.expired': 'true',
          'files.download.error_reason': 'expired',
        });
      });

      it('throws FileAccessError, not FileUrlExpiredError, when its grant can\'t be read, and records the expiry as unknown', async () => {
        const { fetch } = respondingFetch(401, { headers: HTML });

        const error = await download(PRE_AUTHORIZED_URL, fetch);

        expect(error).toBeInstanceOf(FileAccessError);
        expect(error).not.toBeInstanceOf(FileUrlExpiredError);
        expect(recorded()).toMatchObject({
          'files.download.url.pre_authorized': true,
          'files.download.url.expired': 'unknown',
          'files.download.error_reason': 'refused',
        });
      });

      it('throws FileAccessError as the app when it was sent without a token and its grant hasn\'t expired', async () => {
        const { fetch, calls } = respondingFetch(403, { headers: HTML });
        const url = preAuthorizedUrlExpiringIn(HOUR);

        const error = await openFileStream(target('file-tenant', url), { fetch }).catch((err: unknown) => err);

        expect(calls).toEqual([{ url, authorization: undefined }]);
        expect(error).toMatchObject({ name: 'FileAccessError', status: 403, actor: 'app' });
        expect(recorded()).toMatchObject({ 'files.download.token': 'not_sent', 'files.download.url.expired': 'false' });
      });

      it.each<[string, string, string]>([
        ['has expired', preAuthorizedUrlExpiringIn(-HOUR), 'true'],
        ['can\'t be read', PRE_AUTHORIZED_URL, 'unknown'],
      ])('throws FileUrlExpiredError when it was sent without a token and its grant %s', async (_case, url, expired) => {
        const { fetch, calls } = respondingFetch(401, { headers: HTML });

        const error = await openFileStream(target('file-tenant', url), { fetch }).catch((err: unknown) => err);

        expect(calls).toEqual([{ url, authorization: undefined }]);
        expect(error).toMatchObject({ name: 'FileUrlExpiredError', reason: 'firstFetch' });
        expect(recorded()).toMatchObject({
          'files.download.token': 'not_sent',
          'files.download.url.expired': expired,
          'files.download.error_reason': 'expired',
        });
      });
    });

    it('throws FileUrlExpiredError with reason reread when an earlier read through the handle succeeded', async () => {
      const { fetch } = respondingFetch(401, { headers: HTML });

      const error = await download(urlExpiringIn(-HOUR), fetch, { priorFetchSucceeded: true });

      expect(error).toMatchObject({ name: 'FileUrlExpiredError', reason: 'reread' });
    });

    it.each<[number, string | undefined, FileDownloadReason, string]>([
      [404, undefined, 'notFound', 'not_found'],
      [404, '30', 'notFound', 'not_found'],
      [429, undefined, 'throttled', 'throttled'],
      [429, '30', 'throttled', 'throttled'],
      [503, '30', 'throttled', 'throttled'],
      [503, 'Wed, 11 Nov 2026 12:00:00 GMT', 'throttled', 'throttled'],
      [503, undefined, 'failed', 'failed'],
      [500, undefined, 'failed', 'failed'],
      [502, '30', 'failed', 'failed'],
      [400, undefined, 'failed', 'failed'],
      [409, undefined, 'failed', 'failed'],
    ])('throws FileDownloadError on a %i with Retry-After %p, with reason %s', async (status, retryAfter, reason, attribute) => {
      const headers: Record<string, string> = retryAfter ? { ...HTML, 'retry-after': retryAfter } : HTML;
      const { fetch, calls, body } = respondingFetch(status, { headers });

      const error = await download(urlExpiringIn(HOUR), fetch);

      expect(error).toBeInstanceOf(FileDownloadError);
      expect(error).toMatchObject({ reason, status, retryAfter });
      expect(calls).toHaveLength(1);
      expect(body.read).toBe(false);
      const attributes = recorded();
      expect(attributes).toMatchObject({ 'files.download.error_reason': attribute, 'http.response.status_code': status });
      // The URL's expiry is read only after a 401 or 403.
      expect(attributes).not.toHaveProperty(['files.download.url.expired']);
    });

    it('says when to retry a throttled request', async () => {
      const { fetch } = respondingFetch(429, { headers: { 'retry-after': '30' } });

      const error = await download(DOWNLOAD_URL, fetch);

      expect((error as Error).message).toBe('cannot download file: the request was throttled (status 429). Retry after 30 seconds.');
    });

    it.each<[number, string, string, Record<string, unknown>]>([
      [401, urlExpiringIn(HOUR), 'unauthenticated', { name: 'FileAccessError', actor: 'app' }],
      [404, DOWNLOAD_URL, 'itemNotFound', { name: 'FileDownloadError', reason: 'notFound' }],
    ])('keeps a JSON body\'s error code on a %i, on the error and the span but not the counter, and never the body', async (status, url, code, expected) => {
      const message = 'not-a-real-service-message';
      const { fetch, body } = respondingFetch(status, {
        headers: JSON_TYPE,
        body: JSON.stringify({ error: { code, message } }),
      });

      const error = await download(url, fetch);

      expect(error).toMatchObject({ ...expected, status, errorCode: code });
      expect((error as Error).message).toContain(`(status ${status}, code ${code})`);
      expect((error as Error).message).not.toContain(message);
      expect(body.read).toBe(true);
      expect(spans[0].span.setAttribute).toHaveBeenCalledWith('files.download.error_code', code);
      expect(recorded()).not.toHaveProperty(['files.download.error_code']);
    });

    it('records no error code for a JSON body that isn\'t a service error', async () => {
      const { fetch } = respondingFetch(404, { headers: JSON_TYPE, body: '[1, 2, 3]' });

      const error = await download(DOWNLOAD_URL, fetch);

      expect(error).toMatchObject({ reason: 'notFound', errorCode: undefined });
      expect(spans[0].span.setAttribute).not.toHaveBeenCalledWith('files.download.error_code', expect.anything());
    });

    it.each<[string, string]>([
      ['isn\'t valid JSON', '{"error":{"code":"itemNotFound"'],
      ['runs past the 2048 bytes the SDK reads', JSON.stringify({ error: { code: 'itemNotFound' }, pad: 'x'.repeat(3000) })],
    ])('records no error code when a JSON body %s, and still throws by the status', async (_case, text) => {
      const { fetch, body } = respondingFetch(404, { headers: JSON_TYPE, body: text });

      const error = await download(DOWNLOAD_URL, fetch);

      expect(error).toBeInstanceOf(FileDownloadError);
      expect(error).toMatchObject({ reason: 'notFound', status: 404, errorCode: undefined });
      expect(body.read).toBe(true);
      expect(spans[0].span.setAttribute).not.toHaveBeenCalledWith('files.download.error_code', expect.anything());
      expect(recorded()).toMatchObject({ 'files.download.error_reason': 'not_found' });
    });

    describe('a JSON error body that stalls after part of it is sent', () => {
      /** Sends part of an error envelope, then nothing more, and tracks whether it was released. Like fetch, it fails the body when `signal` aborts. */
      function stallingFetch(status: number, signal?: AbortSignal) {
        const body = { released: false };
        const fetch: FileFetch = async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('{"error":{"code":"itemNotFound"'));
                signal?.addEventListener('abort', () => controller.error(signal.reason));
              },
              cancel() {
                body.released = true;
              },
            }),
            { status, headers: JSON_TYPE }
          );
        return { fetch, body };
      }

      beforeEach(() => jest.useFakeTimers({ doNotFake: ['Date'] }));
      afterEach(() => jest.useRealTimers());

      it('stops waiting on it after 5 seconds, releases it, and throws by the status', async () => {
        const { fetch, body } = stallingFetch(404);
        let settled = false;
        const pending = download(DOWNLOAD_URL, fetch).finally(() => (settled = true));

        await jest.advanceTimersByTimeAsync(4_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        const error = await pending;

        expect(error).toBeInstanceOf(FileDownloadError);
        expect(error).toMatchObject({ reason: 'notFound', status: 404, errorCode: undefined });
        expect(body.released).toBe(true);
        expect(recorded()).toMatchObject({ 'files.download.error_reason': 'not_found' });
      });

      it('throws by the status alone on a 401 past the deadline', async () => {
        const { fetch } = stallingFetch(401);
        const pending = download(urlExpiringIn(HOUR), fetch);

        await jest.advanceTimersByTimeAsync(5_000);
        const error = await pending;

        expect(error).toBeInstanceOf(FileAccessError);
        expect(error).toMatchObject({ status: 401, actor: 'app', errorCode: undefined });
      });

      it('throws the abort without waiting for the deadline when the caller aborts while it is read', async () => {
        const controller = new AbortController();
        const { fetch } = stallingFetch(404, controller.signal);
        let settled = false;
        const pending = download(DOWNLOAD_URL, fetch, { signal: controller.signal }).finally(() => (settled = true));

        await jest.advanceTimersByTimeAsync(1_000);
        controller.abort();
        await jest.advanceTimersByTimeAsync(0);
        expect(settled).toBe(true);
        const error = await pending;

        expect(error).not.toBeInstanceOf(FileDownloadError);
        expect(isCancel(error)).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
        expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledTimes(1);
      });
    });

    it.each([404, 429, 500])('throws FileDownloadError, an Error but not a FileError, on a %i', async (status) => {
      const { fetch } = respondingFetch(status);

      const error = await download(DOWNLOAD_URL, fetch);

      expect(error).toBeInstanceOf(FileDownloadError);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(FileError);
    });

    it('lets a network failure through as the HTTP client\'s own error, and counts the request', async () => {
      const failure = new TypeError('fetch failed');
      const fetch: FileFetch = async () => { throw failure; };

      const error = await download(DOWNLOAD_URL, fetch);

      expect(error).toBe(failure);
      expect(recorded()).toMatchObject({ 'files.download.error_reason': 'network' });
      expect(recorded()).not.toHaveProperty(['http.response.status_code']);
    });

    it('records a request the caller cancelled as cancelled, not a network failure, and throws the client\'s own error', async () => {
      const controller = new AbortController();
      const failure = Object.assign(new Error('canceled'), { name: 'CanceledError' });
      const fetch: FileFetch = async () => {
        // What the HTTP client does when the caller's signal aborts the request in flight.
        controller.abort();
        throw failure;
      };

      const error = await download(DOWNLOAD_URL, fetch, { signal: controller.signal });

      expect(error).toBe(failure);
      expect(recorded()).toMatchObject({ 'files.download.error_reason': 'cancelled' });
    });

    it('records an abort error as a network failure when the caller\'s signal wasn\'t aborted', async () => {
      const controller = new AbortController();
      const failure = new DOMException('The operation was aborted.', 'AbortError');
      const fetch: FileFetch = async () => { throw failure; };

      const error = await download(DOWNLOAD_URL, fetch, { signal: controller.signal });

      expect(error).toBe(failure);
      expect(recorded()).toMatchObject({ 'files.download.error_reason': 'network' });
    });

    it('keeps the token out of the HTTP client\'s own error when the request gets no response', async () => {
      // Takes the connection and drops it, so the client fails with no response.
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;

      try {
        const error = await openFileStream(target('file-tenant', `https://127.0.0.1:${port}/personal/a/download.aspx?UniqueId=1`), {
          httpClient: new HttpClient(),
          ...withToken,
        }).catch((err: unknown) => err);

        expect(error).toMatchObject({ isAxiosError: true, code: 'ECONNRESET' });
        // Still readable, so a caller can tell a request that got no response from one never sent.
        expect((error as { request?: unknown }).request).toBeDefined();
        expect(inspect(error, { depth: null })).not.toContain(SP_TOKEN);
        expect(JSON.stringify(error)).not.toContain(SP_TOKEN);
        expect(inspect(error, { depth: null })).not.toContain('download.aspx');
        expect(JSON.stringify(error)).not.toContain('download.aspx');
        expect(JSON.stringify((error as { toJSON: () => unknown }).toJSON())).not.toContain('download.aspx');
        expect((error as { config?: { url?: string } }).config?.url).toContain('download.aspx');
        expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledTimes(1);
      } finally {
        server.close();
      }
    });

    it('keeps a pre-authorized URL sent without a token out of the HTTP client\'s own error when the request gets no response', async () => {
      const server = createServer((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;

      try {
        const error = await openFileStream(target('file-tenant', `https://127.0.0.1:${port}/personal/a/download.aspx?UniqueId=1&tempauth=not-a-real-tempauth`), {
          httpClient: new HttpClient(),
        }).catch((err: unknown) => err);

        expect(error).toMatchObject({ isAxiosError: true, code: 'ECONNRESET' });
        expect(inspect(error, { depth: null })).not.toContain('not-a-real-tempauth');
        expect(JSON.stringify(error)).not.toContain('not-a-real-tempauth');
        expect(JSON.stringify((error as { toJSON: () => unknown }).toJSON())).not.toContain('not-a-real-tempauth');
      } finally {
        server.close();
      }
    });

    it('keeps the token out of the HTTP client\'s own error when the caller aborts while the body is read', async () => {
      // Sends the headers and part of the body, then waits, so the caller aborts after a success.
      const server = createHttpServer((_req, res) => {
        res.writeHead(200, { 'content-length': '100' });
        res.write('partial');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      // The download URL has to be https, so the test server is reached over http, still through the client's own adapter, which is what fails the body.
      const plaintext: Middleware = {
        invoke: (context, next) => {
          const send = getAdapter('http');
          (context.config as RequestConfig).adapter = (config) => send({ ...config, url: config.url?.replace(/^https:/, 'http:') });
          return next();
        },
      };
      const controller = new AbortController();

      try {
        const { stream } = await openFileStream(target('file-tenant', `https://127.0.0.1:${port}/personal/a/download.aspx?UniqueId=1`), {
          httpClient: new HttpClient({ middlewares: [plaintext] }),
          signal: controller.signal,
          ...withToken,
        });
        const reader = stream.getReader();
        await reader.read();
        controller.abort();
        const error = await reader.read().catch((err: unknown) => err);

        expect(isCancel(error)).toBe(true);
        expect(inspect(error, { depth: null })).not.toContain(SP_TOKEN);
        expect(JSON.stringify(error)).not.toContain(SP_TOKEN);
        expect(inspect(error, { depth: null })).not.toContain('download.aspx');
        expect(JSON.stringify(error)).not.toContain('download.aspx');
      } finally {
        server.closeAllConnections();
        server.close();
      }
    });

    it('stops waiting on a JSON error body that stalls through the HTTP client after 5 seconds, and throws by the status', async () => {
      const server = createHttpServer((_req, res) => {
        res.writeHead(404, { ...JSON_TYPE, 'content-length': '100' });
        res.write('{"error":{"code":"itemNotFound"');
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const { port } = server.address() as AddressInfo;
      const plaintext: Middleware = {
        invoke: (context, next) => {
          const send = getAdapter('http');
          (context.config as RequestConfig).adapter = (config) => send({ ...config, url: config.url?.replace(/^https:/, 'http:') });
          return next();
        },
      };
      // Only the deadline is faked, so the socket still runs on the real clock.
      jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'] });
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

      try {
        let settled = false;
        const pending = openFileStream(target('file-tenant', `https://127.0.0.1:${port}/personal/a/download.aspx?UniqueId=1`), {
          httpClient: new HttpClient({ middlewares: [plaintext] }),
          ...withToken,
        })
          .catch((err: unknown) => err)
          .finally(() => (settled = true));
        // The deadline starts once the error body is read.
        while (!setTimeoutSpy.mock.calls.some(([, ms]) => ms === 5_000)) {
          await new Promise((resolve) => setImmediate(resolve));
        }

        await jest.advanceTimersByTimeAsync(4_999);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);
        const error = await pending;

        expect(error).toBeInstanceOf(FileDownloadError);
        expect(error).toMatchObject({ reason: 'notFound', status: 404, errorCode: undefined });
      } finally {
        setTimeoutSpy.mockRestore();
        jest.useRealTimers();
        server.closeAllConnections();
        server.close();
      }
    });

    it.each(['not-a-real-failure', null])('lets %p through unchanged when the HTTP client throws it for a request that carried the token', async (failure) => {
      const calls: Array<string | undefined> = [];
      const fetch: FileFetch = async (_url, init) => {
        calls.push(init?.headers?.['Authorization']);
        throw failure;
      };

      const error = await download(DOWNLOAD_URL, fetch);

      expect(calls).toEqual([`Bearer ${SP_TOKEN}`]);
      expect(error).toBe(failure);
      expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledTimes(1);
    });

    it('leaves the HTTP client\'s own error as the client threw it when the request carried no token', async () => {
      const failure = Object.assign(new Error('not-a-real-failure'), {
        config: { headers: { Accept: 'application/octet-stream' } },
        request: {},
      });
      const calls: Array<string | undefined> = [];
      const fetch: FileFetch = async (_url, init) => {
        calls.push(init?.headers?.['Authorization']);
        throw failure;
      };

      const error = await openFileStream(target('file-tenant', PRE_AUTHORIZED_URL), { fetch }).catch((err: unknown) => err);

      expect(calls).toEqual([undefined]);
      expect(error).toBe(failure);
      // Hiding the token would have made `request` non-enumerable.
      expect(Object.keys(failure)).toEqual(['config', 'request']);
      expect(failure.config.headers).toEqual({ Accept: 'application/octet-stream' });
      expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledTimes(1);
    });

    it('throws the abort, not a download error, when the caller aborts while the error body is read, and counts the request', async () => {
      const controller = new AbortController();
      const fetch: FileFetch = async () => {
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(body) {
              // What fetch does when its signal aborts partway through the body.
              controller.abort();
              body.error(controller.signal.reason);
            },
          },
          { highWaterMark: 0 }
        );
        return new Response(stream, { status: 500, headers: JSON_TYPE });
      };

      const error = await download(DOWNLOAD_URL, fetch, { signal: controller.signal });

      expect(error).not.toBeInstanceOf(FileError);
      expect(error).not.toBeInstanceOf(FileDownloadError);
      expect(isCancel(error)).toBe(true);
      expect(recordTeamsBotFilesDownloadRequest).toHaveBeenCalledTimes(1);
      const [attributes] = jest.mocked(recordTeamsBotFilesDownloadRequest).mock.calls[0];
      expect(attributes).toMatchObject({ 'http.response.status_code': 500 });
      expect(attributes).not.toHaveProperty(['files.download.error_reason']);
    });

    it('never records the URL, its expiry, the token or the body, on the spans, the counter, the error or the log', async () => {
      const url = urlExpiringIn(HOUR);
      const [expiryParam, expiry] = [...new URL(url).searchParams].pop()!;
      const serviceMessage = 'not-a-real-service-message';
      const { fetch } = respondingFetch(401, {
        headers: JSON_TYPE,
        body: JSON.stringify({ error: { code: 'unauthenticated', message: serviceMessage } }),
      });
      const { error: errors, warn, info, debug, trace, log } = logger();

      const error = await download(url, fetch, { log });

      const recordedText = JSON.stringify([
        spans.map(({ name, options, span }) => [
          name,
          options,
          jest.mocked(span.setAttribute).mock.calls,
          jest.mocked(span.setAttributes).mock.calls,
        ]),
        jest.mocked(recordTeamsBotFilesDownloadRequest).mock.calls,
        (error as Error).message,
        errors,
        warn,
        info,
        debug,
        trace,
      ]);
      // The host is in the token's scope by design. The path and query are what carry the file and its expiry.
      for (const secret of [SP_TOKEN, expiry, expiry.split('.')[1], serviceMessage, '/personal/', 'UniqueId', expiryParam]) {
        expect(recordedText).not.toContain(secret);
      }
    });
  });
});
