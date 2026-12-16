/**
 * Integration tests for how a file is read depending on whose turn it is, against live Graph.
 *
 * On an agentic user's turn, a file is read through Graph as the agentic user via its `contentUrl`, in personal, group
 * chat and channel scope, and a bot card's download URL is left unread. A file with no `contentUrl` is refused before any
 * request. A turn marked as an agentic user's but missing an ID fails closed rather than reading as the bot. On any
 * other turn, including an agentic app instance's with no user, a file with only a `contentUrl` is never read through Graph:
 * it isn't listed, and reading it throws before any request.
 *
 * A bot turn reads the written file's real SharePoint download URL, which Graph returns for it, with no token. This is
 * skipped when `TEST_FILE_CONTENT_URL` is set, since the setup then writes no file.
 *
 * The file is one the setup writes to the agentic user's own drive, or the one `TEST_FILE_CONTENT_URL` names. It isn't
 * a Teams attachment, because no automated route mints one. These must never be described as end-to-end file receive.
 *
 * Two tests run the turn through a real app built with the app's credentials, so the app picks the identity and
 * gets its token itself. The app reads through its cloud's Graph host, so these fail when `TEST_GRAPH_BASEURL` names a
 * different one.
 *
 * They need an agentic user in the env file, as `.env.agentic-identity-prod` has, and are skipped without one. When the
 * setup can't get a file to read, each test that needs it fails with the reason.
 */
import { randomUUID } from 'crypto';
import {
  type Account,
  type AgenticIdentity,
  cloudFromName,
  FILE_DOWNLOAD_INFO_CONTENT_TYPE,
  IMessageActivity,
  IToken,
  MessageActivity,
} from '@microsoft/teams.api';
import { FileCredentialError, IDownloadedFile } from '@microsoft/teams.apps';
import { Client as HttpClient, ConsoleLogger } from '@microsoft/teams.common';

// `openFileStream`, `selectFilesCredential`, `TokenManager` and `createTestApp` aren't exported from the package, so
// they come from its build output. Build `packages/apps` before running these.
import {
  openFileStream,
  type OpenedFileStream,
  type SharePointCredential,
} from '@microsoft/teams.apps/dist/files/download';
import { downloadUrlExpiry } from '@microsoft/teams.apps/dist/files/download-url-expiry';
import { selectFilesCredential } from '@microsoft/teams.apps/dist/files-credential';
import { createTestApp } from '@microsoft/teams.apps/dist/test-utils';
import { TokenManager } from '@microsoft/teams.apps/dist/token-manager';

// The app's credentials and the agentic user to read as, under the names `fixture.ts` uses.
const clientId = process.env['AZURE_CLIENT_ID'];
const clientSecret = process.env['AZURE_CLIENT_SECRET'];
const tenantId = process.env['AZURE_TENANT_ID'];
const agenticAppId = process.env['TEST_AGENTIC_APP_INSTANCE_ID'];
const agenticUserId = process.env['TEST_AGENTIC_USER_ID'];

// Optional. A file already shared with the agentic user, so the setup needs no write permission to make one.
const preProvisionedContentUrl = process.env['TEST_FILE_CONTENT_URL'];

// Optional. The drive the setup writes its file to. Defaults to the agentic user's own drive.
const driveIdSetting = process.env['TEST_GRAPH_DRIVE_ID'];

// Graph's host, for the helper and the setup alike.
const graphRoot = (process.env['TEST_GRAPH_BASEURL'] ?? 'https://graph.microsoft.com').replace(/\/+$/, '');

// There's no fallback to an app-only token. An agentic user reads only as itself, so a run as the app wouldn't test
// the agentic route.
const configured = Boolean(clientId && clientSecret && tenantId && agenticAppId && agenticUserId);
const describeIfConfigured = configured ? describe : describe.skip;

const log = new ConsoleLogger('files.agentic.test');

// The app passes its shared HTTP client to every download. Without one there's no transport.
const http = new HttpClient();

// The app's token manager, which the setup and the selected credential share.
let tokens: TokenManager | undefined;

/** What the setup found. When there's no file to read, `unavailableReason` says why. */
const setup: {
  unavailableReason?: string;
  token?: string;
  permissions: string[];
  /** The file's browsable URL, which an attachment carries as `contentUrl`. */
  contentUrl?: string;
  /** Where the file came from. */
  provenance?: string;
  /** The bytes the setup wrote, when it wrote the file. */
  seededBytes?: Buffer;
  seededDriveId?: string;
  seededItemId?: string;
} = { permissions: [] };

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A random hex id, the shape the .NET tests use, so a stray file from any SDK matches the same name pattern. */
function guid(): string {
  return randomUUID().replace(/-/g, '');
}

/**
 * The permissions a token carries: its `roles`, and its `scp` split on spaces. An agentic user's token is delegated,
 * so its permissions are in `scp`. Read here rather than with the SDK's code, so the setup doesn't depend on the code
 * under test. An unreadable token carries none.
 */
function permissionsOf(token: string): string[] {
  const segments = token.split('.');
  if (segments.length < 2) {
    return [];
  }

  try {
    const claims = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8'));
    const roles: unknown[] = Array.isArray(claims.roles) ? claims.roles : [];
    const scopes: unknown[] = typeof claims.scp === 'string' ? claims.scp.split(/\s+/) : [];
    return [...roles, ...scopes].filter((p): p is string => typeof p === 'string' && p.length > 0);
  } catch {
    return [];
  }
}

/** Whether a permission can read a file. */
function canReadFiles(permission: string): boolean {
  return /^(files|sites)\./i.test(permission);
}

/** Whether a permission can write a file to a drive, which the setup needs to make one. */
function canWriteFiles(permission: string): boolean {
  return /^(files|sites)\.readwrite/i.test(permission) || /^sites\.(fullcontrol|manage)\.all$/i.test(permission);
}

/**
 * Graph's sharing token for `url`: `u!` and the URL's base64url, without padding. Written from Graph's documentation
 * rather than taken from the helper, so the setup doesn't depend on the code under test.
 */
function sharingToken(url: string): string {
  return `u!${Buffer.from(url, 'utf8').toString('base64url')}`;
}

/** A Graph call as the agentic user. Its errors are the caller's to handle. */
function graph(method: string, path: string, text?: string): Promise<Response> {
  return fetch(`${graphRoot}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${setup.token}`,
      ...(text === undefined ? {} : { 'content-type': 'text/plain' }),
    },
    body: text,
  });
}

/** The start of a response's body, for a reason that says what Graph answered. */
async function bodyOf(response: Response): Promise<string> {
  const body = await response.text().catch(() => '');
  return body.length > 512 ? `${body.slice(0, 512)}…` : body;
}

/**
 * Gets the agentic user's Graph token, then a file to read. Never throws. It records why it couldn't, so each test can
 * say so.
 */
async function prepare(): Promise<void> {
  // The startup check warns that an app with only a secret has no SharePoint credential. These tests never use one, so
  // the token manager logs only errors. It uses the app's cloud, so the token comes from the same authority.
  const cloud = process.env['CLOUD'];
  tokens = new TokenManager(
    { clientId, clientSecret, tenantId, cloud: cloud ? cloudFromName(cloud) : undefined },
    new ConsoleLogger('files.agentic.test', { level: 'error' })
  );

  try {
    // `.default` is what the app asks for, so the token carries whatever the blueprint holds.
    const token = await tokens.getAgenticUserToken(`${graphRoot}/.default`, agenticAppId!, agenticUserId!, tenantId);
    setup.token = token?.toString();
  } catch (err) {
    setup.unavailableReason = `could not get the agentic user's Graph token: ${messageOf(err)}`;
    return;
  }

  if (!setup.token) {
    setup.unavailableReason = 'the agentic user\'s Graph token came back empty';
    return;
  }

  setup.permissions = permissionsOf(setup.token);

  if (!setup.permissions.some(canReadFiles)) {
    // A token can arrive carrying nothing that reads a file, as when the blueprint has no Graph file permission. Naming the
    // permissions it has says which is missing.
    setup.unavailableReason =
      setup.permissions.length === 0
        ? 'the agentic user\'s Graph token carries no permissions, so none is consented on the blueprint'
        : 'the agentic user\'s Graph token carries no Files.* or Sites.* permission ' +
          `(has: ${setup.permissions.join(', ')})`;
    return;
  }

  await resolveFile();
}

/**
 * Finds a file to read. A file named by `TEST_FILE_CONTENT_URL` comes first, because writing one needs a permission the
 * helper doesn't, and a token that holds it can't show the read permission alone is enough.
 */
async function resolveFile(): Promise<void> {
  if (preProvisionedContentUrl) {
    if (!URL.canParse(preProvisionedContentUrl)) {
      setup.unavailableReason = `TEST_FILE_CONTENT_URL is not an absolute URL: '${preProvisionedContentUrl}'`;
      return;
    }

    setup.contentUrl = preProvisionedContentUrl;
    setup.provenance = 'pre-provisioned (TEST_FILE_CONTENT_URL)';
    await waitUntilResolvable();
    return;
  }

  if (!setup.permissions.some(canWriteFiles)) {
    setup.unavailableReason =
      'no TEST_FILE_CONTENT_URL is set and the agentic user\'s token carries no write permission, so the setup ' +
      'can\'t write a file to the agentic user\'s own drive. Either consent Files.ReadWrite.All on the blueprint, or ' +
      'set TEST_FILE_CONTENT_URL to the webUrl of a file already shared with the agentic user.';
    return;
  }

  await seedFile();
}

/**
 * Writes a small file the tests own, which `afterAll` deletes.
 *
 * Its name has a space and a non-ASCII character on purpose. They make the file's `webUrl` percent-encoded, which is
 * where the sharing token the helper builds could differ from the URL Teams sends. A unit test can't show that, because
 * it checks the helper's encoding against its own expectation rather than against Graph.
 */
async function seedFile(): Promise<void> {
  try {
    let driveId = driveIdSetting;

    if (!driveId) {
      // The agentic user's own drive, so it can write and read the file as itself. A file anywhere else would have to
      // be shared with it first.
      const drive = await graph('GET', '/v1.0/me/drive');
      if (!drive.ok) {
        const body = await bodyOf(drive);
        setup.unavailableReason = `could not find the agentic user's own drive to write to: ${drive.status} ${body}`;
        return;
      }

      driveId = ((await drive.json()) as { id: string }).id;
    }

    const text = `teams-sdk integration seed ${guid()}\n`;
    const name = `teams-sdk integration ${guid()} caf\u00e9.txt`;
    const response = await graph('PUT', `/v1.0/drives/${driveId}/root:/${encodeURIComponent(name)}:/content`, text);

    if (!response.ok) {
      setup.unavailableReason = `could not write a file: ${response.status} ${await bodyOf(response)}`;
      return;
    }

    const item = (await response.json()) as { id: string; webUrl: string };
    setup.seededBytes = Buffer.from(text, 'utf8');
    setup.seededDriveId = driveId;
    setup.seededItemId = item.id;
    setup.contentUrl = item.webUrl;
    setup.provenance = `written by the setup to drive ${driveId}`;

    await waitUntilResolvable();
  } catch (err) {
    setup.unavailableReason = `writing a file threw: ${messageOf(err)}`;
  }
}

/**
 * Waits until the file resolves through `/shares`, so a failure means the helper's fetch failed rather than that
 * SharePoint hadn't caught up. This reads the file's metadata, not its bytes, so it doesn't do what the tests check.
 */
async function waitUntilResolvable(): Promise<void> {
  const path = `/v1.0/shares/${sharingToken(setup.contentUrl!)}/driveItem`;

  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const response = await graph('GET', path);
      if (response.ok) {
        return;
      }

      // Only a 404 is worth waiting out. A 401 or 403 is a permission problem that waiting won't fix.
      if (response.status !== 404) {
        const body = await bodyOf(response);
        setup.unavailableReason = `the file did not resolve through /shares: ${response.status} ${body}`;
        return;
      }

      await new Promise((resolve) => setTimeout(resolve, 2000));
    }

    setup.unavailableReason = 'the file never resolved through /shares within 10 seconds';
  } catch (err) {
    setup.unavailableReason = `resolving the file through /shares threw: ${messageOf(err)}`;
  }
}

/** Deletes the file the setup wrote. Never throws, so a stray file can't hide a test result. */
async function cleanUp(): Promise<void> {
  if (!setup.seededDriveId || !setup.seededItemId) {
    return;
  }

  try {
    const response = await graph('DELETE', `/v1.0/drives/${setup.seededDriveId}/items/${setup.seededItemId}`);
    // The fixed name prefix makes a stray file easy to find if this ever stops working.
    log.info(`cleanup of the written file: ${response.status}`);
  } catch (err) {
    log.warn(`cleanup of the written file threw: ${messageOf(err)}`);
  }
}

/**
 * The written file's SharePoint download URL, which Graph returns for it. It's pre-authorized and expires about an hour
 * after it's issued. Never logged, because it grants access to the file. Throws when the setup didn't write the file.
 */
async function sharePointDownloadUrl(): Promise<string> {
  if (!setup.seededDriveId || !setup.seededItemId) {
    throw new Error('setup failed: the setup didn\'t write the file, so there\'s no SharePoint download URL for it');
  }

  const response = await graph(
    'GET',
    `/v1.0/drives/${setup.seededDriveId}/items/${setup.seededItemId}?select=id,@microsoft.graph.downloadUrl`
  );
  expect(response.status).toBe(200);
  const url = ((await response.json()) as Record<string, unknown>)['@microsoft.graph.downloadUrl'];
  expect(typeof url).toBe('string');
  return url as string;
}

/** Open `downloadUrl` on a bot turn's personal message with no SharePoint credential. */
function openOnABotTurn(downloadUrl: string) {
  return openFileStream(
    { scope: 'personal', downloadUrl, tenantId },
    { priorFetchSucceeded: false, httpClient: http, log }
  );
}

/**
 * Throws the setup's reason when there's no file to read, so the test fails with it. When there is, logs the token's
 * permissions and where the file came from, so a pass is clear about which grant made it work.
 */
function requireFile(): void {
  if (setup.unavailableReason || !setup.contentUrl) {
    throw new Error(`setup failed: ${setup.unavailableReason ?? 'no file was found'}`);
  }

  log.info(`token permissions: ${setup.permissions.join(', ')}`);
  log.info(`file: ${setup.provenance}`);
}

/**
 * The Graph credential the app selects for a turn to `recipient`, with the token requests the app makes. Records each
 * request.
 */
function selectedCredential(recipient: Partial<Account>, agenticIdentity?: AgenticIdentity) {
  const requests = { agentic: 0 };
  const credential = selectFilesCredential({
    agenticIdentity,
    recipient,
    tenantId,
    graphBaseUrlRoot: graphRoot,
    // What the app's `getAgenticGraphToken` does: the agentic user's token, or none without both IDs.
    getAgenticGraphToken: async (id, tenant) => {
      requests.agentic++;
      if (!id.agenticAppId || !id.agenticUserId) {
        return null;
      }

      return tokens!.getAgenticUserToken(
        `${graphRoot}/.default`,
        id.agenticAppId,
        id.agenticUserId,
        id.tenantId || tenant
      );
    },
  });

  return { credential, requests };
}

/** The credential the app selects for the agentic user's turn. */
function agenticCredential() {
  const selected = selectedCredential({ role: 'agenticUser', agenticAppId, agenticUserId, tenantId });

  // Without a credential of its own, the agentic user reads nothing, and every test here would fail for that reason.
  expect(selected.credential?.actor).toBe('agenticUser');
  return { credential: selected.credential!, requests: selected.requests };
}

/** A SharePoint credential that records each request. An agentic user's turn must never use it. */
function recordingSharePointCredential() {
  const requests: { scope: string; tenantId: string }[] = [];
  const credential: SharePointCredential = {
    token: async (scope, tenantId) => {
      requests.push({ scope, tenantId });
      return 'not-a-real-token';
    },
  };

  return { credential, requests };
}

/** Reads the whole body, as the unit tests read a stream. */
async function drain(opened: OpenedFileStream): Promise<Buffer> {
  const reader = opened.stream.getReader();
  const chunks: Buffer[] = [];

  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    chunks.push(Buffer.from(chunk.value));
  }

  return Buffer.concat(chunks);
}

// The `.invalid` host never resolves, so anything the app sent there would fail.
const SERVICE_URL = 'https://service.invalid/teams';

/**
 * A turn to the agentic app instance in a personal chat, with one file at the setup's `contentUrl`. With `user`, it's that
 * agentic user's turn. Without one, it's the agentic app instance acting as itself.
 */
function agenticTurn(user: string | undefined, content: object): IMessageActivity {
  return new MessageActivity('here is the file')
    .withFrom({ id: 'user-id', name: 'User', role: 'user' })
    .withRecipient({
      id: 'agent-id',
      name: 'Agent',
      role: user ? 'agenticUser' : 'agenticAppInstance',
      // An agentic user's turn needs no blueprint ID. An agentic app instance needs one for the SDK to build its AgenticIdentity.
      agenticAppBlueprintId: user ? undefined : clientId!,
      agenticAppId,
      agenticUserId: user,
      tenantId,
    })
    .withConversation({ id: 'conversation-id', conversationType: 'personal', tenantId })
    .withChannelId('msteams')
    .withServiceUrl(SERVICE_URL)
    .withChannelData({ tenant: { id: tenantId! } })
    .addAttachments({
      contentType: FILE_DOWNLOAD_INFO_CONTENT_TYPE,
      name: 'report.txt',
      contentUrl: setup.contentUrl,
      content,
    })
    .toInterface();
}

/**
 * Run `turn` through a real app with the app's credentials, and download its file in the message handler. Counts
 * the requests the app sends. Throws when the app reads through a different Graph host from the setup's.
 */
async function downloadThroughApp(turn: IMessageActivity) {
  let sent = 0;
  const result: { listed?: number; downloaded?: IDownloadedFile; error?: unknown } = {};

  const app = createTestApp({
    clientId,
    clientSecret,
    tenantId,
    logger: new ConsoleLogger('files.agentic.test', { level: 'error' }),
    client: new HttpClient({
      interceptors: [
        {
          request: ({ config }) => {
            sent++;
            return config;
          },
        },
      ],
    }),
  });

  // The app gets its Graph token for its cloud's Graph host, which `CLOUD` sets. A file the setup found through
  // another host isn't one this tests.
  if (app.graphBaseUrl?.toLowerCase() !== graphRoot.toLowerCase()) {
    throw new Error(
      `setup failed: the app reads files through its cloud's Graph host (${app.graphBaseUrl}), ` +
        `not TEST_GRAPH_BASEURL (${graphRoot})`
    );
  }

  // The token the turn arrives with. `process` is called directly, so no inbound token is needed.
  const token: IToken = {
    appId: clientId!,
    serviceUrl: SERVICE_URL,
    from: 'azure',
    fromId: 'urn:botframework:azure',
    toString: () => 'not-a-real-token',
    isExpired: () => false,
  };

  app.on('message', async ({ files }) => {
    try {
      const listed = await files.list();
      result.listed = listed.length;
      if (listed.length > 0) {
        result.downloaded = await listed[0].download();
      }
    } catch (err) {
      result.error = err;
    }
  });

  await app.start();
  try {
    await app.process({ token, body: turn });
  } finally {
    await app.stop();
  }

  return { ...result, sent };
}

describeIfConfigured('Files on an agentic user\'s turn', () => {
  beforeAll(prepare, 60000);
  afterAll(cleanUp, 30000);

  it.each([['personal'], ['groupChat'], ['channel']] as const)(
    'reads through Graph as the agentic user in %s',
    async (scope) => {
      requireFile();

      const graphCredential = agenticCredential();
      const sharePointCredential = recordingSharePointCredential();

      // A live 401 for a download URL. If the helper sent it here, it would fail instead of returning the file.
      const downloadUrl = `${graphRoot}/v1.0/me?download=not-a-real-download-url`;

      const opened = await openFileStream(
        { scope, downloadUrl, contentUrl: setup.contentUrl, tenantId },
        {
          priorFetchSucceeded: false,
          credential: graphCredential.credential,
          sharePointCredential: sharePointCredential.credential,
          httpClient: http,
          log,
        }
      );

      const bytes = await drain(opened);

      expect(bytes.length).toBeGreaterThan(0);
      expect(opened.sourceUrl).toContain('/v1.0/shares/u!');
      expect(opened.sourceUrl).toMatch(/\/driveItem\/content$/);
      expect(graphCredential.requests).toEqual({ agentic: 1 });
      // The bot's SharePoint token is never requested on an agentic user's turn.
      expect(sharePointCredential.requests).toEqual([]);

      if (setup.seededBytes) {
        // Only when the setup wrote the file. It shows the redirect reached this file, which a 200 alone doesn't.
        expect(bytes.equals(setup.seededBytes)).toBe(true);
      }

      log.info(`an agentic user's turn in ${scope} read ${bytes.length} bytes through Graph`);
    }
  );

  it.each([['personal'], ['groupChat'], ['channel']] as const)(
    'refuses a file with no contentUrl in %s as the agentic user, before any request',
    async (scope) => {
      const graphCredential = agenticCredential();
      const urls: string[] = [];
      const recordingHttp = {
        get: async (url: string) => {
          urls.push(url);
          throw new Error('no request was expected');
        },
      } as unknown as HttpClient;

      const error = await openFileStream(
        { scope, downloadUrl: 'https://files.invalid/never-fetched.txt' },
        { priorFetchSucceeded: false, credential: graphCredential.credential, httpClient: recordingHttp, log }
      ).catch((err: unknown) => err);

      expect((error as Error).message).toBe('cannot download file: no content URL is available');
      expect(urls).toEqual([]);
      expect(graphCredential.requests).toEqual({ agentic: 0 });
    }
  );

  it('fails closed on an agentic user\'s turn whose recipient has no agentic app ID, before any request', async () => {
    requireFile();

    // The turn is still the agentic user's, so it must not read as the bot.
    const requests = { agentic: 0 };
    const credential = selectFilesCredential({
      recipient: { role: 'agenticUser', agenticUserId, tenantId },
      tenantId,
      graphBaseUrlRoot: graphRoot,
      getAgenticGraphToken: async () => {
        requests.agentic++;
        return null;
      },
    });
    const urls: string[] = [];
    const recordingHttp = {
      get: async (url: string) => {
        urls.push(url);
        throw new Error('no request was expected');
      },
    } as unknown as HttpClient;

    const error = await openFileStream(
      { scope: 'personal', downloadUrl: 'https://files.invalid/never-fetched.txt', contentUrl: setup.contentUrl },
      { priorFetchSucceeded: false, credential, httpClient: recordingHttp, log }
    ).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(FileCredentialError);
    expect(error).toMatchObject({ actor: 'agenticUser' });
    expect((error as Error).message).toContain('its recipient has no agentic app ID');
    expect(urls).toEqual([]);
    expect(requests).toEqual({ agentic: 0 });
  });

  it('never reads a file with only a contentUrl on a bot turn, before any request', async () => {
    requireFile();

    // A bot turn reads a file only from its download URL, so the file the agentic user reads above is refused.
    const requests = { agentic: 0 };
    const credential = selectFilesCredential({
      recipient: { role: 'bot' },
      tenantId,
      graphBaseUrlRoot: graphRoot,
      getAgenticGraphToken: async () => {
        requests.agentic++;
        return null;
      },
    });
    const urls: string[] = [];
    const recordingHttp = {
      get: async (url: string) => {
        urls.push(url);
        throw new Error('no request was expected');
      },
    } as unknown as HttpClient;

    const sharePointCredential = recordingSharePointCredential();

    const error = await openFileStream(
      { scope: 'personal', contentUrl: setup.contentUrl, tenantId },
      {
        priorFetchSucceeded: false,
        credential,
        sharePointCredential: sharePointCredential.credential,
        httpClient: recordingHttp,
        log,
      }
    ).catch((err: unknown) => err);

    expect((error as Error).message).toBe('cannot download personal file: no download URL is available');
    expect(urls).toEqual([]);
    expect(requests).toEqual({ agentic: 0 });
    expect(sharePointCredential.requests).toEqual([]);
  });

  it('gives an agentic app instance with no user no credential, so it never reads the file as the agentic user', async () => {
    requireFile();

    // The same agentic app instance acting as itself, with no user. It has no Graph token of its own, and the app's token
    // would read as a different identity.
    const selected = selectedCredential(
      { role: 'agenticAppInstance', agenticAppId, tenantId },
      { agenticAppBlueprintId: clientId!, agenticAppId }
    );
    expect(selected.credential).toBeUndefined();

    const urls: string[] = [];
    const recordingHttp = {
      get: async (url: string) => {
        urls.push(url);
        throw new Error('no request was expected');
      },
    } as unknown as HttpClient;

    // The file the agentic user reads in the tests above.
    const error = await openFileStream(
      { scope: 'personal', contentUrl: setup.contentUrl },
      { priorFetchSucceeded: false, credential: selected.credential, httpClient: recordingHttp, log }
    ).catch((err: unknown) => err);

    // With no credential the turn reads like a bot's, so a file with no download URL is refused.
    expect((error as Error).message).toBe('cannot download personal file: no download URL is available');
    expect(urls).toEqual([]);
    expect(selected.requests).toEqual({ agentic: 0 });
  });

  it('reads the file on an agentic user\'s turn through the app\'s ctx.files', async () => {
    requireFile();

    // Graph can't resolve this sharing link, so the read falls back to the contentUrl.
    const result = await downloadThroughApp(
      agenticTurn(agenticUserId, {
        downloadUrl: 'https://files.invalid/never-fetched.txt',
        uniqueId: 'unique-id',
        fileType: 'txt',
      })
    );

    expect(result.error).toBeUndefined();
    expect(result.listed).toBe(1);
    // The link read and the contentUrl read, so the file came from the fallback rather than the link.
    expect(result.sent).toBe(2);
    expect(result.downloaded!.sourceUrl).toBe(`${graphRoot}/v1.0/shares/${sharingToken(setup.contentUrl!)}/driveItem/content`);

    const bytes = Buffer.from(result.downloaded!.bytes);
    if (setup.seededBytes) {
      expect(bytes.equals(setup.seededBytes)).toBe(true);
    } else {
      expect(bytes.length).toBeGreaterThan(0);
    }

    log.info(`an agentic user's turn read ${bytes.length} bytes through the app`);
  });

  it('does not list the file on an agentic app instance\'s turn with no user, and sends nothing', async () => {
    requireFile();

    // Not an agentic user's turn, so the file is read only from a download URL, and this one has none.
    const result = await downloadThroughApp(agenticTurn(undefined, { uniqueId: 'unique-id', fileType: 'txt' }));

    expect(result.error).toBeUndefined();
    expect(result.listed).toBe(0);
    expect(result.sent).toBe(0);
  });

  (preProvisionedContentUrl ? describe.skip : describe)('a bot turn\'s real SharePoint download URL', () => {
    it('reads the file without a token, and reads the URL\'s expiry as not passed', async () => {
      requireFile();
      const url = await sharePointDownloadUrl();

      expect(downloadUrlExpiry(url)).toBe('fresh');

      const bytes = await drain(await openOnABotTurn(url));

      expect(bytes.equals(setup.seededBytes!)).toBe(true);
    });
  });
});
