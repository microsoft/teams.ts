/**
 * Integration tests for inbound file downloads over a real network.
 *
 * These check what unit tests can't: that a download's byte fetch and its error mapping hold against a live Microsoft
 * endpoint. The URLs aren't Teams download URLs, because no automated route mints one. Graph stands in. Most of these
 * send no token. Their URLs that should be sent carry the pre-authorizing parameter only because, without a SharePoint
 * token, the download helper sends nothing else. Graph ignores it. The expiry tests send a placeholder token instead,
 * which Graph rejects. These must never be described as end-to-end file receive. Manual end-to-end testing is still the
 * only evidence for that.
 *
 * The tests through the app build a real app whose `token` function returns a fake token, run a turn through it, and
 * download the file from the message handler's `ctx.files`. They check that a token issued for a client secret is
 * never sent, and that a token issued for a certificate is.
 *
 * Unlike the rest of this suite, these need no real credentials, env file or fixture.
 */
import {
  Attachment,
  FILE_DOWNLOAD_INFO_CONTENT_TYPE,
  IMessageActivity,
  IToken,
  MessageActivity,
} from '@microsoft/teams.api';
import {
  FileAccessError,
  FileDownloadError,
  FileError,
  FileSharePointTokenError,
  FileUrlExpiredError,
  IDownloadedFile,
  IIncomingFile,
} from '@microsoft/teams.apps';
import { Client as HttpClient, ConsoleLogger } from '@microsoft/teams.common';

// `FilesAccessor`, `openFileStream` and `createTestApp` aren't exported from the package, so they come from its build
// output. Build `packages/apps` before running these.
import { openFileStream, type SharePointCredential } from '@microsoft/teams.apps/dist/files/download';
import { FilesAccessor } from '@microsoft/teams.apps/dist/files/files-accessor';
import { createTestApp } from '@microsoft/teams.apps/dist/test-utils';

// Public and unauthenticated, and returns real bytes with a real content type. Stands in for a download URL that
// serves the file.
const PUBLIC_BYTES_URL = 'https://graph.microsoft.com/v1.0/$metadata?tempauth=not-a-real-tempauth';

// Needs a token, so a request without one gets a real 401 from a live Microsoft service. Its synthetic grant expired an
// hour ago, so it stands in for an expired pre-authorized URL.
const UNAUTHORIZED_URL = `https://graph.microsoft.com/v1.0/me?tempauth=${expiryIn(-60 * 60)}`;

// The same 401, for a pre-authorized URL whose grant can't be read.
const UNREADABLE_GRANT_URL = 'https://graph.microsoft.com/v1.0/me?tempauth=not-a-real-tempauth';

// An API version Graph doesn't have, so a request gets a real 404 with a JSON error body.
const NOT_FOUND_URL = 'https://graph.microsoft.com/v9.9/$metadata?tempauth=not-a-real-tempauth';

// Not pre-authorized, so without a SharePoint credential the helper must stop before sending it. The `.invalid` host
// never resolves, so a request that was sent would fail with the HTTP client's connection error instead.
const NOT_PRE_AUTHORIZED_URL = 'https://files.invalid/personal/report.docx';

// Needs a token, so Graph rejects the placeholder token with a real 401 and a JSON error code. The expiry tests add a
// synthetic `tempauth` value to it.
const NEEDS_TOKEN_URL = 'https://graph.microsoft.com/v1.0/me';

const log = new ConsoleLogger('files.test');

// The app passes its shared HTTP client to every download. Without one there's no transport.
const http = new HttpClient();

/** A synthetic `tempauth` value that expires `secondsFromNow` away, with only an `exp` claim. */
function expiryIn(secondsFromNow: number): string {
  const claims = { exp: Math.floor(Date.now() / 1000) + secondsFromNow };
  return ['x', Buffer.from(JSON.stringify(claims)).toString('base64url'), 'x'].join('.');
}

// SharePoint's app ID. The app sends only a token issued for SharePoint, so the fake tokens carry it as their audience
// even though Graph stands in for SharePoint.
const SHAREPOINT_APP_ID = '00000003-0000-0ff1-ce00-000000000000';

/**
 * A fake token shaped like one Entra issues for SharePoint, so the app sends it. `appidacr`, when given, is how the app
 * authenticated: '1' is a client secret and '2' a certificate. The signature is filler, so Graph rejects it.
 */
function fakeToken(appidacr?: '1' | '2'): string {
  const claims = { aud: SHAREPOINT_APP_ID, appidacr, tid: 'tenant-id', exp: Math.floor(Date.now() / 1000) + 60 * 60 };
  const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url');

  return [encode({ alg: 'RS256', typ: 'JWT' }), encode(claims), 'c2ln'].join('.');
}

/** A SharePoint credential that returns a placeholder token, which Graph rejects, and records each request. */
function placeholderCredential() {
  const requests: { scope: string; tenantId: string }[] = [];
  const credential: SharePointCredential = {
    token: async (scope, tenantId) => {
      requests.push({ scope, tenantId });
      return fakeToken();
    },
  };

  return { credential, requests };
}

/** Open `downloadUrl` on a bot turn's personal message with the placeholder credential, and return what it threw. */
async function downloadWithPlaceholderToken(downloadUrl: string) {
  const { credential, requests } = placeholderCredential();

  // Whether each request carried an `Authorization` header. Only its presence is kept, never the value.
  const authorized: boolean[] = [];
  const recording = new HttpClient({
    interceptors: [
      {
        request: ({ config }) => {
          authorized.push(Boolean(config.headers?.Authorization));
          return config;
        },
      },
    ],
  });

  const error = await openFileStream(
    { scope: 'personal', downloadUrl, tenantId: 'tenant-id' },
    { priorFetchSucceeded: false, httpClient: recording, log, sharePointCredential: credential }
  ).catch((err: unknown) => err);

  expect(requests).toEqual([{ scope: 'https://graph.microsoft.com/.default', tenantId: 'tenant-id' }]);
  // A pre-authorized URL gets the same refusal without a token, so check the token was sent.
  expect(authorized.slice(0, 1)).toEqual([true]);
  return error;
}

/** The one file on a bot turn's personal message, read with no SharePoint credential. */
async function personalFile(downloadUrl: string): Promise<IIncomingFile> {
  const attachment: Attachment = {
    contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
    name: 'report.xml',
    content: { downloadUrl, uniqueId: 'unique-id', fileType: 'xml' },
  };

  const activity = MessageActivity.from({
    type: 'message',
    conversation: { id: 'conversation-id', conversationType: 'personal' },
    attachments: [attachment],
  } as unknown as IMessageActivity);

  const noCredential: SharePointCredential = { kind: 'none', token: async () => undefined };
  const files = await new FilesAccessor(activity, log, http, undefined, undefined, noCredential).list();

  expect(files).toHaveLength(1);
  return files[0];
}

// What the app reads from the environment when it's built that could change the credential its downloads use. The
// tests through the app clear these, so a developer's own settings can't give the app a different credential.
const APP_ENV_NAMES = [
  'CLIENT_ID',
  'CLIENT_SECRET',
  'TENANT_ID',
  'MANAGED_IDENTITY_CLIENT_ID',
  'CLIENT_CERTIFICATE_PATH',
  'CLIENT_CERTIFICATE_BASE64',
  'CLIENT_CERTIFICATE_PASSWORD',
  'SEND_X5C',
  'CLOUD',
];

// The `.invalid` host never resolves, so anything the app sent there would fail.
const SERVICE_URL = 'https://service.invalid/teams';

// The token a turn arrives with. `process` is called directly, so no inbound token is needed.
const inboundToken: IToken = {
  appId: 'client-id',
  serviceUrl: SERVICE_URL,
  from: 'azure',
  fromId: 'urn:botframework:azure',
  toString: () => 'not-a-real-token',
  isExpired: () => false,
};

/** A bot turn: a user's personal message to the bot, with one file. The tenant is in both places the app reads it. */
function botTurn(downloadUrl: string): IMessageActivity {
  return new MessageActivity('here is the file')
    .withFrom({ id: 'user-id', name: 'User', role: 'user' })
    .withRecipient({ id: 'bot-id', name: 'Bot', role: 'bot' })
    .withConversation({ id: 'conversation-id', conversationType: 'personal', tenantId: 'tenant-id' })
    .withChannelId('msteams')
    .withServiceUrl(SERVICE_URL)
    .withChannelData({ tenant: { id: 'tenant-id' } })
    .addAttachments({
      contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
      name: 'report.xml',
      content: { downloadUrl, uniqueId: 'unique-id', fileType: 'xml' },
    })
    .toInterface();
}

/**
 * Run a bot turn with one file at `downloadUrl` through a real app, and download the file in the message handler. The
 * app's `token` function returns a fake token issued with `appidacr`. Records each token the app asked for, and whether
 * each request it sent carried a token.
 */
async function downloadThroughApp(downloadUrl: string, appidacr: '1' | '2') {
  const asked: { scope: string | string[]; tenantId?: string }[] = [];
  const sent: boolean[] = [];
  const result: { listed?: number; downloaded?: IDownloadedFile; error?: unknown } = {};

  const app = createTestApp({
    clientId: 'client-id',
    tenantId: 'tenant-id',
    token: async (scope, tenantId) => {
      asked.push({ scope, tenantId });
      return fakeToken(appidacr);
    },
    logger: new ConsoleLogger('files.test', { level: 'error' }),
    client: new HttpClient({
      interceptors: [
        {
          request: ({ config }) => {
            sent.push(config.headers.has('Authorization'));
            return config;
          },
        },
      ],
    }),
  });

  app.on('message', async ({ files }) => {
    try {
      const listed = await files.list();
      result.listed = listed.length;
      result.downloaded = await listed[0].download();
    } catch (err) {
      result.error = err;
    }
  });

  await app.start();
  try {
    await app.process({ token: inboundToken, body: botTurn(downloadUrl) });
  } finally {
    await app.stop();
  }

  return { ...result, asked, sent };
}

describe('Files', () => {
  it('downloads real bytes from a pre-authorized URL without a token', async () => {
    const file = await personalFile(PUBLIC_BYTES_URL);

    const downloaded = await file.download();

    expect(downloaded.bytes.length).toBeGreaterThan(0);
    expect(downloaded.sourceUrl).toBe(PUBLIC_BYTES_URL);
    // From the live response's header, which also carries a charset parameter.
    expect(downloaded.contentType.toLowerCase()).toMatch(/^application\/xml/);
  });

  it('maps a real 401 on a pre-authorized URL whose grant has expired onto FileUrlExpiredError', async () => {
    const file = await personalFile(UNAUTHORIZED_URL);

    const error = await file.download().catch((err: unknown) => err);

    // Not an HTML login page handed back as the file.
    expect(error).toBeInstanceOf(FileUrlExpiredError);
    expect((error as FileUrlExpiredError).reason).toBe('firstFetch');
  });

  it('reports reread when a prior fetch succeeded', async () => {
    // Same live 401, opposite reason: the caller's re-fetch state chooses the reason, not the response.
    const error = await openFileStream(
      { scope: 'personal', downloadUrl: UNAUTHORIZED_URL },
      { priorFetchSucceeded: true, httpClient: http, log }
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileUrlExpiredError);
    expect((error as FileUrlExpiredError).reason).toBe('reread');
  });

  it('maps a real 401 on a pre-authorized URL whose grant can\'t be read, sent without a token, onto FileUrlExpiredError', async () => {
    const file = await personalFile(UNREADABLE_GRANT_URL);

    const error = await file.download().catch((err: unknown) => err);

    // Without a token, only the URL's grant authorized it, and that grant isn't known to be valid.
    expect(error).toBeInstanceOf(FileUrlExpiredError);
    expect((error as FileUrlExpiredError).reason).toBe('firstFetch');
  });

  it('maps a real 404 onto FileDownloadError', async () => {
    const file = await personalFile(NOT_FOUND_URL);

    const error = await file.download().catch((err: unknown) => err);

    // The error code comes from the live JSON body.
    expect(error).toBeInstanceOf(FileDownloadError);
    expect(error).not.toBeInstanceOf(FileError);
    expect(error).toMatchObject({ reason: 'notFound', status: 404, errorCode: 'ResourceNotFound' });
  });

  it('stops without sending a download URL that isn\'t pre-authorized when there is no SharePoint credential', async () => {
    // A download URL that isn't pre-authorized needs a SharePoint token, so with no credential nothing is sent.
    const file = await personalFile(NOT_PRE_AUTHORIZED_URL);

    const error = await file.download().catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileSharePointTokenError);
    expect((error as FileSharePointTokenError).reason).toBe('noCredential');
  });

  it('maps a real 401 on a URL whose expiry hasn\'t passed onto FileAccessError as the app', async () => {
    const error = await downloadWithPlaceholderToken(`${NEEDS_TOKEN_URL}?tempauth=${expiryIn(60 * 60)}`);

    // Sending the file again won't help, so it isn't FileUrlExpiredError. The error code comes from the live JSON body.
    expect(error).toBeInstanceOf(FileAccessError);
    expect(error).toMatchObject({ actor: 'app', status: 401, errorCode: 'InvalidAuthenticationToken' });
  });

  it('maps a real 401 onto FileUrlExpiredError when the URL\'s expiry has passed', async () => {
    const error = await downloadWithPlaceholderToken(`${NEEDS_TOKEN_URL}?tempauth=${expiryIn(-60 * 60)}`);

    expect(error).toBeInstanceOf(FileUrlExpiredError);
    expect((error as FileUrlExpiredError).reason).toBe('firstFetch');
  });

  it('maps a real 401 onto FileAccessError as the app when the URL has no expiry, as it isn\'t known to have expired', async () => {
    const error = await downloadWithPlaceholderToken(NEEDS_TOKEN_URL);

    expect(error).toBeInstanceOf(FileAccessError);
    expect(error).toMatchObject({ actor: 'app', status: 401, errorCode: 'InvalidAuthenticationToken' });
  });

  describe('through the app', () => {
    const saved: Record<string, string | undefined> = {};

    beforeAll(() => {
      for (const name of APP_ENV_NAMES) {
        saved[name] = process.env[name];
        delete process.env[name];
      }
    });

    afterAll(() => {
      for (const name of APP_ENV_NAMES) {
        if (saved[name] === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = saved[name];
        }
      }
    });

    it('never sends a token issued for a client secret, and still reads a pre-authorized download URL', async () => {
      const result = await downloadThroughApp(PUBLIC_BYTES_URL, '1');

      expect(result.error).toBeUndefined();
      expect(result.listed).toBe(1);
      expect(result.downloaded?.bytes.length).toBeGreaterThan(0);
      expect(result.downloaded?.sourceUrl).toBe(PUBLIC_BYTES_URL);
      // The app asked for a token for the URL's host, then sent the one request without it.
      expect(result.asked).toEqual([{ scope: 'https://graph.microsoft.com/.default', tenantId: 'tenant-id' }]);
      expect(result.sent).toEqual([false]);
    });

    it('stops a download URL that needs the bot\'s token when the token function returns a token issued for a client secret', async () => {
      const result = await downloadThroughApp(NOT_PRE_AUTHORIZED_URL, '1');

      expect(result.listed).toBe(1);
      expect(result.error).toBeInstanceOf(FileSharePointTokenError);
      expect((result.error as FileSharePointTokenError).reason).toBe('clientSecretToken');
      expect(result.asked).toEqual([{ scope: 'https://files.invalid/.default', tenantId: 'tenant-id' }]);
      // Nothing was sent, with a token or without one.
      expect(result.sent).toEqual([]);
    });

    it('sends a token issued for a certificate, so Graph\'s 401 on a pre-authorized download URL maps onto FileAccessError as the app', async () => {
      // The same turn as the first test, with a token the app may send. Graph rejects the fake token, and the URL's
      // grant can't be read, so it isn't known to have expired.
      const result = await downloadThroughApp(PUBLIC_BYTES_URL, '2');

      expect(result.listed).toBe(1);
      expect(result.error).toBeInstanceOf(FileAccessError);
      expect(result.error).toMatchObject({ actor: 'app', status: 401 });
      expect(result.asked).toEqual([{ scope: 'https://graph.microsoft.com/.default', tenantId: 'tenant-id' }]);
      expect(result.sent).toEqual([true]);
    });
  });
});
