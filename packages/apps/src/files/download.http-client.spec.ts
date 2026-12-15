import { createServer as createHttpServer } from 'http';
import { type AddressInfo } from 'net';
import { Readable } from 'stream';
import { inspect } from 'util';

import { type AxiosResponse, type InternalAxiosRequestConfig, isCancel } from 'axios';

import { FILE_DOWNLOAD_INFO_CONTENT_TYPE, type IMessageActivity, MessageActivity } from '@microsoft/teams.api';
import {
  Client as HttpClient,
  ConsoleLogger,
  type Middleware,
  type MiddlewareContext,
  type MiddlewareNext,
  type RequestConfig,
} from '@microsoft/teams.common';

import { openFileStream, type GraphCredential, type SharePointCredential } from './download';
import { FileUrlExpiredError } from './errors';
import { FilesAccessor } from './files-accessor';
import { encodeSharingUrl } from './graph-share';
import { IncomingFile } from './incoming-file';

/** A JWT-shaped SharePoint token. Only its `aud` claim is read. */
const SP_TOKEN = `e30.${Buffer.from(JSON.stringify({ aud: '00000003-0000-0ff1-ce00-000000000000' })).toString('base64url')}.sig`;

/**
 * Answers the request with a canned response instead of hitting the network, and records
 * the merged config axios would have sent.
 *
 * It is a middleware that installs an adapter: running as middleware proves the download
 * goes through the client's pipeline, and capturing at the adapter observes headers after
 * instance defaults and per-request headers have been merged.
 */
class CapturingTransport implements Middleware {
  readonly requests: InternalAxiosRequestConfig[] = [];

  constructor(
    private readonly status: number,
    private readonly body: string,
    private readonly headers: Record<string, string> = {}
  ) { }

  async invoke<R = AxiosResponse, D = any>(
    context: MiddlewareContext<D>,
    next: MiddlewareNext<R>
  ): Promise<R> {
    (context.config as RequestConfig).adapter = async (config: InternalAxiosRequestConfig) => {
      this.requests.push(config);

      return {
        status: this.status,
        statusText: '',
        headers: this.headers,
        config,
        data: Readable.from([Buffer.from(this.body)]),
      } as unknown as AxiosResponse;
    };

    return next();
  }

  get lastRequest(): InternalAxiosRequestConfig {
    return this.requests[this.requests.length - 1];
  }

  /** Case-insensitive header lookup against the merged request axios would have sent. */
  header(name: string): unknown {
    return this.lastRequest?.headers?.get(name) ?? undefined;
  }
}

function fileWith(client: HttpClient, downloadUrl = 'https://download.example/notes.txt?tempauth=abc'): IncomingFile {
  return new IncomingFile({
    name: 'notes.txt',
    scope: 'personal',
    source: 'botActivity',
    downloadUrl,
    httpClient: client,
  });
}

describe('file download via HttpClient', () => {
  it('downloads through the client and streams the bytes back', async () => {
    const transport = new CapturingTransport(200, 'hello world', { 'content-type': 'text/plain' });
    const client = new HttpClient({ middlewares: [transport] });

    const downloaded = await fileWith(client).download();

    expect(downloaded.text()).toBe('hello world');
    expect(downloaded.contentType).toBe('text/plain');
    expect(transport.lastRequest.url).toBe('https://download.example/notes.txt?tempauth=abc');
    expect(transport.lastRequest.method).toBe('get');
    expect(transport.lastRequest.responseType).toBe('stream');
  });

  // The client's own token is for the Bot API and must not reach file storage.
  it('does not attach an Authorization header even when the client has a token', async () => {
    const transport = new CapturingTransport(200, 'hi');
    const client = new HttpClient({
      token: 'super-secret-app-token',
      middlewares: [transport],
    });

    await fileWith(client).download();

    expect(transport.header('Authorization')).toBeUndefined();
  });

  // A default `Authorization` header is merged in by `withConfig` independently of the token, so suppressing the
  // token alone would still leak the bot's credential to the third-party storage host.
  it('does not attach an Authorization header even when the client has one as a default header', async () => {
    const transport = new CapturingTransport(200, 'hi');
    const client = new HttpClient({
      headers: { Authorization: 'Bearer super-secret-app-token' },
      middlewares: [transport],
    });

    await fileWith(client).download();

    expect(transport.header('Authorization')).toBeUndefined();
  });

  // Dropping the token must not cost us the rest of the client's configuration.
  it('preserves the client User-Agent and registered middleware', async () => {
    const transport = new CapturingTransport(200, 'hi');
    const client = new HttpClient({
      token: 'super-secret-app-token',
      headers: { 'User-Agent': 'teams.ts-test/1.0' },
      middlewares: [transport],
    });

    await fileWith(client).download();

    expect(transport.requests).toHaveLength(1);
    expect(transport.header('User-Agent')).toBe('teams.ts-test/1.0');
  });

  it('maps a 401 on an expired URL onto FileUrlExpiredError rather than throwing a transport error', async () => {
    const transport = new CapturingTransport(401, '');
    const client = new HttpClient({ middlewares: [transport] });
    // A pre-authorized URL with a synthetic value that expired in 2001.
    const expiredUrl = `https://download.example/notes.txt?tempauth=x.${Buffer.from(JSON.stringify({ exp: '1000000000' })).toString('base64url')}.x`;

    await expect(fileWith(client, expiredUrl).download()).rejects.toThrow(FileUrlExpiredError);
  });

  it('surfaces other non-2xx statuses as FileDownloadError', async () => {
    const transport = new CapturingTransport(500, '');
    const client = new HttpClient({ middlewares: [transport] });

    await expect(fileWith(client).download()).rejects.toMatchObject({ name: 'FileDownloadError', reason: 'failed', status: 500 });
  });

  it.each([
    ['a 429 with Retry-After is throttled, with the header trimmed', 429, ' 30 ', { reason: 'throttled', retryAfter: '30' }],
    ['a 503 with a blank Retry-After failed', 503, ' ', { reason: 'failed', retryAfter: undefined }],
  ])('reads the Retry-After header: %s', async (_, status, retryAfter, expected) => {
    const transport = new CapturingTransport(status, '', { 'retry-after': retryAfter });
    const client = new HttpClient({ middlewares: [transport] });

    await expect(fileWith(client).download()).rejects.toMatchObject({ name: 'FileDownloadError', status, ...expected });
  });

  it('reads the service\'s error code from a JSON error body', async () => {
    const transport = new CapturingTransport(404, '{"error":{"code":"itemNotFound","message":"The item wasn\'t found."}}', {
      'content-type': 'application/json',
    });
    const client = new HttpClient({ middlewares: [transport] });

    await expect(fileWith(client).download()).rejects.toMatchObject({
      name: 'FileDownloadError',
      reason: 'notFound',
      status: 404,
      errorCode: 'itemNotFound',
    });
  });

  it('keeps the service\'s text out of a download URL read\'s error', async () => {
    const transport = new CapturingTransport(404, '{"error":{"code":"itemNotFound","message":"Service-side text."}}', {
      'content-type': 'application/json',
    });
    const client = new HttpClient({ middlewares: [transport] });

    const error = await fileWith(client).download().catch((err: unknown) => err);

    expect(error).toMatchObject({ name: 'FileDownloadError', details: undefined });
    expect((error as Error).message).not.toContain('Service-side text');
  });

  it('prefers an explicitly injected fetch over the client', async () => {
    const transport = new CapturingTransport(200, 'from client');
    const client = new HttpClient({ middlewares: [transport] });

    const file = new IncomingFile({
      name: 'notes.txt',
      scope: 'personal',
      source: 'botActivity',
      downloadUrl: 'https://download.example/notes.txt?tempauth=abc',
      httpClient: client,
      fetch: async () => new Response(new TextEncoder().encode('from fetch')),
    });

    expect((await file.download()).text()).toBe('from fetch');
    expect(transport.requests).toHaveLength(0);
  });

  // Walks the real path (accessor -> IncomingFile -> request) so a dropped link fails here.
  it('threads the client from FilesAccessor through to the request', async () => {
    const transport = new CapturingTransport(200, 'threaded', { 'content-type': 'text/plain' });
    const client = new HttpClient({ middlewares: [transport] });

    const activity = MessageActivity.from({
      type: 'message',
      conversation: { conversationType: 'personal' },
      attachments: [
        {
          contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
          name: 'report.pdf',
          content: { downloadUrl: 'https://download.example/report.pdf?tempauth=abc' },
        },
      ],
    } as unknown as IMessageActivity);

    const accessor = new FilesAccessor(activity, new ConsoleLogger('threading.spec'), client);
    const file = await accessor.first();

    expect(file).toBeDefined();
    expect((await file!.download()).text()).toBe('threaded');
    expect(transport.requests).toHaveLength(1);
    expect(transport.lastRequest.url).toBe('https://download.example/report.pdf?tempauth=abc');
  });

  it('threads the attachment tenant and the SharePoint credential from FilesAccessor through to the request', async () => {
    const transport = new CapturingTransport(200, 'threaded', { 'content-type': 'text/plain' });
    const client = new HttpClient({ middlewares: [transport] });
    const token = jest.fn(async () => SP_TOKEN);

    const activity = MessageActivity.from({
      type: 'message',
      conversation: { conversationType: 'personal' },
      attachments: [
        {
          contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
          name: 'report.pdf',
          content: {
            downloadUrl: 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1',
            tenantId: 'file-tenant',
          },
        },
      ],
    } as unknown as IMessageActivity);

    const sharePointCredential: SharePointCredential = { conversationTenantId: 'conversation-tenant', token };
    const accessor = new FilesAccessor(
      activity,
      new ConsoleLogger('threading.spec'),
      client,
      undefined,
      undefined,
      sharePointCredential
    );
    const file = await accessor.first();

    expect((await file!.download()).text()).toBe('threaded');
    expect(token).toHaveBeenCalledWith('https://contoso.sharepoint.com/.default', 'file-tenant');
    expect(transport.requests).toHaveLength(1);
    expect(transport.header('Authorization')).toBe(`Bearer ${SP_TOKEN}`);
  });

  it('asks for the token in the conversation\'s tenant when the attachment\'s tenantId isn\'t a string', async () => {
    const transport = new CapturingTransport(200, 'threaded', { 'content-type': 'text/plain' });
    const client = new HttpClient({ middlewares: [transport] });
    const token = jest.fn(async () => SP_TOKEN);

    const activity = MessageActivity.from({
      type: 'message',
      conversation: { conversationType: 'personal' },
      attachments: [
        {
          contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
          name: 'report.pdf',
          content: {
            downloadUrl: 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1',
            tenantId: 42,
          },
        },
      ],
    } as unknown as IMessageActivity);

    const sharePointCredential: SharePointCredential = { conversationTenantId: 'conversation-tenant', token };
    const accessor = new FilesAccessor(
      activity,
      new ConsoleLogger('threading.spec'),
      client,
      undefined,
      undefined,
      sharePointCredential
    );
    const file = await accessor.first();

    expect((await file!.download()).text()).toBe('threaded');
    expect(token).toHaveBeenCalledTimes(1);
    expect(token).toHaveBeenCalledWith('https://contoso.sharepoint.com/.default', 'conversation-tenant');
  });

  // The accessor and the dispatcher share one scope check. This walks both, so a group chat file an agentic user's `list()` surfaces is shown to also download, through Graph and as the agent.
  it('downloads a group chat file the accessor surfaced for an Agentic User, through Graph as the agent', async () => {
    const transport = new CapturingTransport(200, 'agentic bytes', { 'content-type': 'text/plain' });
    const client = new HttpClient({ middlewares: [transport] });
    // Unencoded, spaces included, the way the platform delivers it.
    const contentUrl = 'https://contoso.sharepoint.com/personal/a/Documents/Microsoft Teams Chat Files/report.txt';

    const activity = MessageActivity.from({
      type: 'message',
      conversation: { conversationType: 'groupChat' },
      attachments: [
        {
          contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
          contentUrl,
          name: 'report.txt',
          content: { uniqueId: 'odsp-unique-id', fileType: 'txt' },
        },
      ],
    } as unknown as IMessageActivity);

    const credential: GraphCredential = { actor: 'agenticUser', token: async () => 'agent-token' };
    const accessor = new FilesAccessor(activity, new ConsoleLogger('threading.spec'), client, credential);
    const file = await accessor.first();

    expect(file).toBeDefined();
    expect((await file!.download()).text()).toBe('agentic bytes');
    expect(transport.requests).toHaveLength(1);
    expect(transport.lastRequest.url).toContain(`/shares/${encodeSharingUrl(contentUrl)}/driveItem/content`);
    expect(String(transport.header('Authorization'))).toContain('agent-token');
    expect(transport.header('Prefer')).toBe('redeemSharingLink, useGraphUrl');
  });

  it('sends no Prefer header on a bot\'s download URL read', async () => {
    const transport = new CapturingTransport(200, 'hi');
    const client = new HttpClient({ middlewares: [transport] });

    await fileWith(client).download();

    expect(transport.header('Prefer')).toBeUndefined();
  });

  describe('redirect safety', () => {
    /**
     * Storage answers with a 302 to the host actually holding the bytes, so redirects must be followed.
     * An `https` to `http` hop would put the payload on the wire in the clear, so it is refused.
     * The redirect follower drops `Authorization` across unrelated hosts but keeps it on a subdomain, so the hook drops it whenever the host changes.
     *
     * The hook is exercised directly rather than through a real redirect, because the adapter that keeps these tests off the network is the same layer that would perform one.
     */
    async function capturedBeforeRedirect(): Promise<(redirect: Record<string, any>) => void> {
      const transport = new CapturingTransport(200, 'bytes', { 'content-type': 'text/plain' });
      const client = new HttpClient({ middlewares: [transport] });

      await fileWith(client).download();

      const hook = (transport.lastRequest as unknown as { beforeRedirect?: (r: Record<string, any>) => void })
        .beforeRedirect;

      expect(hook).toBeDefined();
      return hook!;
    }

    it('refuses a redirect that downgrades to plaintext HTTP', async () => {
      const beforeRedirect = await capturedBeforeRedirect();

      expect(() => beforeRedirect({ protocol: 'http:', host: 'storage.example' })).toThrow(/must use https/);
    });

    it('allows a redirect that stays on HTTPS', async () => {
      // A storage 302 to another HTTPS host is the ordinary case and must keep working, so the guard cannot simply refuse every redirect.
      const beforeRedirect = await capturedBeforeRedirect();

      expect(() => beforeRedirect({ protocol: 'https:', host: 'storage.example' })).not.toThrow();
    });

    const originalHost = new URL('https://download.example/notes.txt?tempauth=abc').host;

    it.each([
      ['a subdomain of the original host', `files.${originalHost}`],
      ['an unrelated host', 'storage.example'],
      ['another port on the original host', `${originalHost}:8443`],
    ])('drops Authorization on a redirect to %s', async (_, host) => {
      const beforeRedirect = await capturedBeforeRedirect();
      const redirect = { protocol: 'https:', host, headers: { Authorization: 'test-credential' } };

      beforeRedirect(redirect);

      expect(redirect.headers).not.toHaveProperty('Authorization');
    });

    it('drops the header whatever its casing', async () => {
      const beforeRedirect = await capturedBeforeRedirect();
      const redirect = { protocol: 'https:', host: `files.${originalHost}`, headers: { authorization: 'test-credential' } };

      beforeRedirect(redirect);

      expect(redirect.headers).not.toHaveProperty('authorization');
    });

    it('keeps other headers, such as Prefer, on a redirect to another host', async () => {
      const beforeRedirect = await capturedBeforeRedirect();
      const redirect = {
        protocol: 'https:',
        host: 'storage.example',
        headers: { Authorization: 'test-credential', Prefer: 'redeemSharingLink, useGraphUrl' },
      };

      beforeRedirect(redirect);

      expect(redirect.headers).toEqual({ Prefer: 'redeemSharingLink, useGraphUrl' });
    });

    it('keeps Authorization on a redirect that stays on the original host', async () => {
      const beforeRedirect = await capturedBeforeRedirect();
      const redirect = { protocol: 'https:', host: originalHost.toUpperCase(), headers: { Authorization: 'test-credential' } };

      beforeRedirect(redirect);

      expect(redirect.headers.Authorization).toBe('test-credential');
    });
  });
});

describe('an agentic user\'s link read that falls back, through the HTTP client', () => {
  const LINK = 'https://contoso-my.sharepoint.com/:b:/g/personal/a/EaBcDeF?e=xYz12';
  const CONTENT_URL = 'https://contoso.sharepoint.com/personal/a/Documents/report.pdf';
  const linkPath = `/v1.0/shares/${encodeSharingUrl(LINK)}/driveItem/content`;
  const agentic: GraphCredential = { actor: 'agenticUser', token: async () => 'agent-token' };
  const target = { scope: 'personal' as const, downloadUrl: LINK, contentUrl: CONTENT_URL };

  /** A client that answers the link read with a 403 and the contentUrl read with `second`, recording each call and when a body is released. */
  function fallbackClient(second: () => Promise<unknown>) {
    const events: string[] = [];
    const client = {
      get: async (url: string) => {
        const isLink = url.endsWith(linkPath);
        events.push(isLink ? 'get link' : 'get contentUrl');
        if (!isLink) {
          return second();
        }

        const data = Readable.from([Buffer.from('{"error":{"code":"accessDenied"}}')]);
        data.on('close', () => events.push('released link'));
        return { status: 403, statusText: 'Forbidden', data, headers: { 'content-type': 'application/json' } };
      },
    } as unknown as HttpClient;
    return { client, events };
  }

  const ok = async () => ({ status: 200, statusText: 'OK', data: Readable.from([Buffer.from('bytes')]), headers: {} });

  it('releases the link read\'s body before the contentUrl request', async () => {
    const { client, events } = fallbackClient(ok);

    await openFileStream(target, { httpClient: client, credential: agentic });

    expect(events.indexOf('released link')).toBeGreaterThan(-1);
    expect(events.indexOf('released link')).toBeLessThan(events.indexOf('get contentUrl'));
  });

  it('throws the client\'s own error, unchanged, when the contentUrl read is refused a redirect', async () => {
    const refused = new Error('cannot download file: a redirect destination must use https, got "http://storage.example".');
    const { client } = fallbackClient(async () => {
      throw refused;
    });

    const error = await openFileStream(target, { httpClient: client, credential: agentic }).catch((err: unknown) => err);

    expect(error).toBe(refused);
    expect(refused.message).not.toContain('sharing link');
    expect(refused.cause).toBeUndefined();
  });

  it('surfaces a cancel while the link\'s error body is read, without falling back', async () => {
    const controller = new AbortController();
    const { client, events } = fallbackClient(ok);
    const get = client.get.bind(client);
    (client as unknown as { get: unknown }).get = async (url: string, config: unknown) => {
      const response = await get(url, config as never);
      controller.abort();
      return response;
    };

    const error = await openFileStream(target, { httpClient: client, credential: agentic, signal: controller.signal }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
    expect(events).not.toContain('get contentUrl');
  });

  it('surfaces a cancel during the contentUrl read as itself', async () => {
    const controller = new AbortController();
    const { client } = fallbackClient(async () => {
      controller.abort();
      return { status: 403, statusText: 'Forbidden', data: Readable.from([Buffer.from('{"error":{"code":"accessDenied"}}')]), headers: { 'content-type': 'application/json' } };
    });

    const error = await openFileStream(target, { httpClient: client, credential: agentic, signal: controller.signal }).catch((err: unknown) => err);

    expect(isCancel(error)).toBe(true);
    expect((error as Error).cause).toBeUndefined();
  });

  it('prints neither the token nor either address when the contentUrl read gets no response', async () => {
    const server = createHttpServer((req, res) => {
      if (req.url === linkPath) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end('{"error":{"code":"accessDenied"}}');
        return;
      }
      req.socket.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const root = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const error = await openFileStream(target, {
        httpClient: new HttpClient(),
        credential: { ...agentic, baseUrlRoot: root },
      }).catch((err: unknown) => err);

      expect(error).toMatchObject({ isAxiosError: true });
      for (const printed of [JSON.stringify(error), inspect(error, { depth: null }), JSON.stringify((error as { toJSON: () => unknown }).toJSON())]) {
        expect(printed).not.toContain('agent-token');
        expect(printed).not.toContain(encodeSharingUrl(LINK));
        expect(printed).not.toContain(encodeSharingUrl(CONTENT_URL));
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
