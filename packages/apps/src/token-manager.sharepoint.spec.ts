import { createHash, generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AuthenticationResult, Configuration, ConfidentialClientApplication, ManagedIdentityApplication } from '@azure/msal-node';
import forge from 'node-forge';

import { JsonWebToken } from '@microsoft/teams.api';
import { ILogger } from '@microsoft/teams.common';

import { App } from './app';
import * as clientCertificate from './client-certificate';
import * as diagnostics from './diagnostics/helpers';
import { ClientSecretSharePointTokenError } from './files/download';
import * as nodeForge from './node-forge';
import { TestAdapter } from './test-utils';
import { isSharePointScope, TokenManager, TokenManagerOptions } from './token-manager';
import { AppTokenProvider } from './token-provider';

jest.mock('@azure/msal-node');
jest.mock('@microsoft/teams.api', () => {
  const actual = jest.requireActual('@microsoft/teams.api');
  return {
    ...actual,
    JsonWebToken: jest.fn().mockImplementation((value: string) => ({ toString: () => value })),
  };
});

const SCOPE = 'https://contoso.sharepoint.com/.default';
const SHAREPOINT_APP_ID_SCOPE = '00000003-0000-0ff1-ce00-000000000000/.default';
const BOT_SCOPE = 'https://api.botframework.com/.default';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
const TOKEN_EXCHANGE_SCOPE = 'api://AzureADTokenExchange/.default';
const ENV_VARS = [
  'CLIENT_ID',
  'CLIENT_SECRET',
  'TENANT_ID',
  'CLIENT_CERTIFICATE_PATH',
  'CLIENT_CERTIFICATE_BASE64',
  'CLIENT_CERTIFICATE_PASSWORD',
  'SEND_X5C',
  'MANAGED_IDENTITY_CLIENT_ID',
];
const PFX_PASSWORD = 'pfx-password';

// The log text is written out in full here, so a change to it shows up in these tests.
const PATH_SETTING = 'clientCertificatePath (CLIENT_CERTIFICATE_PATH)';
const BASE64_SETTING = 'clientCertificateBase64 (CLIENT_CERTIFICATE_BASE64)';
const FIX =
  'configure a certificate with clientCertificatePath (CLIENT_CERTIFICATE_PATH) or clientCertificateBase64 (CLIENT_CERTIFICATE_BASE64), ' +
  'or a federated identity credential or a managed identity with managedIdentityClientId (MANAGED_IDENTITY_CLIENT_ID)';
const NO_SHAREPOINT_CREDENTIAL =
  'There\'s no credential for file downloads, because SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  `Only pre-authorized download URLs are fetched, and other downloads fail. To fix this, ${FIX}.`;
const APP_TOKEN_CLIENT_SECRET_SHAREPOINT =
  'getAppToken returned a token issued for a client secret for a SharePoint scope. SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  'To download a file, use the file helpers on ctx.files, which get the SharePoint token with a certificate, ' +
  'a federated identity credential or a managed identity.';
const BOTH_CERTIFICATE_SETTINGS = `Both ${PATH_SETTING} and ${BASE64_SETTING} are set. Using ${PATH_SETTING}.`;
const CLIENT_SECRET_SHAREPOINT_TOKEN =
  'The token function returned a SharePoint token issued for a client secret, so it isn\'t sent. SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  `To fix this, ${FIX}. File downloads then use it instead of the token function. ` +
  'Without one, only pre-authorized download URLs are fetched, and other downloads fail.';
const DOWNLOADS_WONT_GET_TOKENS = 'File downloads won\'t get a token until this is fixed.';
const ENCRYPTED_KEY = 'the private key is encrypted. Set clientCertificatePassword (CLIENT_CERTIFICATE_PASSWORD)';
const WRONG_PASSWORD = 'the password is wrong or the file is damaged';
const NODE_FORGE_MISSING =
  'reading a .pfx or .p12 certificate needs the node-forge package. Install it with `npm install node-forge`, or use a PEM certificate.';

type LogEntry = { level: string; message: string };
type ClientKind = 'secret' | 'certificate' | 'assertion';
type MockClient = {
  auth: Configuration['auth'];
  acquireTokenByClientCredential: jest.Mock;
  acquireTokenByUserFederatedIdentityCredential: jest.Mock;
};
type CertificateFile = 'keyThenCertificate' | 'certificateThenKey' | 'pkcs1Key' | 'keyOnly' | 'certificateOnly' | 'encryptedKey' | 'otherKey' | 'pfx' | 'missing';
type CredentialKind = 'secret' | 'certificate' | 'base64 certificate' | 'token function' | 'managed identity' | 'user-assigned FIC' | 'system-assigned FIC';
type FailedLoad = { options: TokenManagerOptions; loadError: string; sharePoint: string; botToken: string };
type MainCredentialKind = Exclude<CredentialKind, 'certificate' | 'base64 certificate'>;

const authResult = (accessToken: string) => ({ accessToken } as AuthenticationResult);
const tokenFunction = async () => 'function-token';

/** The release's debug line for each kind of main credential, which must not change. */
const RELEASE_DEBUG_LINE: Record<MainCredentialKind, string> = {
  'secret': 'Using Client Credentials auth',
  'token function': 'Using custom token factory auth',
  'managed identity': 'Using user managed identity auth',
  'user-assigned FIC': 'Using Federated Identity Credentials auth (user)',
  'system-assigned FIC': 'Using Federated Identity Credentials auth (system)',
};

const infoEntry = (message: string): LogEntry => ({ level: 'info', message });
const warnEntry = (message: string): LogEntry => ({ level: 'warn', message });
const errorEntry = (message: string): LogEntry => ({ level: 'error', message });
const usingForSharePoint = (credential: string) => infoEntry(`Using ${credential} for file downloads.`);
const couldntLoad = (setting: string, reason: string) => `Couldn't load the certificate from ${setting}: ${reason}`;
const downloadFailed = (sharePoint: string, reason: string) => warnEntry(
  `A file download couldn't get a SharePoint token with ${sharePoint}. Without one, only pre-authorized download URLs are fetched, and other downloads fail: ${reason}`
);

function derElement(tag: number, ...contents: Buffer[]) {
  const body = Buffer.concat(contents);
  const lengthBytes: number[] = [];
  for (let n = body.length; n > 0; n >>= 8) {
    lengthBytes.unshift(n & 0xff);
  }
  const length = body.length < 0x80 ? [body.length] : [0x80 | lengthBytes.length, ...lengthBytes];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

/** A self-signed certificate for the key pair, built here so that no private key is checked in. */
function selfSignedCertificate(publicKey: KeyObject, privateKey: KeyObject) {
  const sequence = (...contents: Buffer[]) => derElement(0x30, ...contents);
  const sha256WithRsa = sequence(derElement(0x06, Buffer.from('2a864886f70d01010b', 'hex')), derElement(0x05));
  const name = sequence(derElement(0x31, sequence(derElement(0x06, Buffer.from('550403', 'hex')), derElement(0x0c, Buffer.from('teams-sdk-test')))));
  const tbs = sequence(
    derElement(0xa0, derElement(0x02, Buffer.from([2]))),
    derElement(0x02, Buffer.from([1])),
    sha256WithRsa,
    name,
    sequence(derElement(0x17, Buffer.from('250101000000Z')), derElement(0x17, Buffer.from('350101000000Z'))),
    name,
    publicKey.export({ type: 'spki', format: 'der' })
  );
  return sequence(tbs, sha256WithRsa, derElement(0x03, Buffer.from([0]), sign('sha256', tbs, privateKey)));
}

function toPem(label: string, der: Buffer) {
  return `-----BEGIN ${label}-----\n${(der.toString('base64').match(/.{1,64}/g) ?? []).join('\n')}\n-----END ${label}-----\n`;
}

/** A JWT-shaped string with the given claims, enough for the client authentication check. */
function fakeJwt(claims: Record<string, unknown>) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(claims)}.signature`;
}

function recordingLogger() {
  const entries: LogEntry[] = [];
  // Kept apart, so the release's debug lines don't crowd the other assertions.
  const debugEntries: LogEntry[] = [];
  const record = (level: string) => (...msg: unknown[]) =>
    (level === 'debug' || level === 'trace' ? debugEntries : entries).push({ level, message: msg.join(' ') });
  const logger: ILogger = {
    error: record('error'),
    warn: record('warn'),
    info: record('info'),
    debug: record('debug'),
    trace: record('trace'),
    log: (level, ...msg) => record(level)(...msg),
    child: () => logger,
  };
  return {
    logger,
    entries,
    messages: (level: string) => entries.filter((e) => e.level === level).map((e) => e.message),
    debugMessages: () => debugEntries.map((e) => e.message),
  };
}

describe('TokenManager SharePoint tokens', () => {
  let dir: string;
  let thumbprint: string;
  let sha1Thumbprint: string;
  let pkcs8Key: string;
  let certificatePem: string;
  let pfxBase64: string;
  let certificateFiles: Record<CertificateFile, string>;

  let clients: MockClient[];
  let managedIdentityClients: Array<{ config: unknown; acquireToken: jest.Mock }>;
  /** Overrides the token a kind of client returns, e.g. a JWT issued for a client secret. */
  let issuedTokens: Partial<Record<ClientKind, string>>;
  let spies: jest.SpyInstance[];
  let savedEnv: Record<string, string | undefined>;
  let log: ReturnType<typeof recordingLogger>;

  /** A spy that's restored after the test, unlike the module mocks. */
  const spy = <T extends jest.SpyInstance>(instance: T) => {
    spies.push(instance);
    return instance;
  };

  const clientsOfKind = (kind: ClientKind) => clients.filter((c) =>
    kind === 'secret' ? c.auth.clientSecret : kind === 'certificate' ? c.auth.clientCertificate : c.auth.clientAssertion
  );
  const requestedScopes = () => clients.flatMap((c) => c.acquireTokenByClientCredential.mock.calls.map(([request]) => request.scopes[0]));

  /** What each kind of credentials is called in the logs, and the token the mocks return for it. */
  const credential = (kind: CredentialKind) => ({
    'secret': { name: 'a client secret', token: 'secret-token' },
    'certificate': { name: `the certificate from ${PATH_SETTING}`, token: 'certificate-token' },
    'base64 certificate': { name: `the certificate from ${BASE64_SETTING}`, token: 'certificate-token' },
    'token function': { name: 'the token function', token: 'function-token' },
    'managed identity': { name: 'the managed identity test-client-id', token: 'mi-token' },
    'user-assigned FIC': {
      name: 'a federated identity credential through the managed identity managed-identity-client-id',
      token: 'assertion-token',
    },
    'system-assigned FIC': {
      name: 'a federated identity credential through the system-assigned managed identity',
      token: 'assertion-token',
    },
  })[kind];

  beforeAll(() => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const certificateDer = selfSignedCertificate(publicKey, privateKey);
    certificatePem = toPem('CERTIFICATE', certificateDer);

    thumbprint = createHash('sha256').update(certificateDer).digest('hex').toUpperCase();
    sha1Thumbprint = createHash('sha1').update(certificateDer).digest('hex').toUpperCase();
    pkcs8Key = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const pfx = forge.pkcs12.toPkcs12Asn1(
      forge.pki.privateKeyFromPem(pkcs8Key),
      forge.pki.certificateFromPem(certificatePem),
      PFX_PASSWORD,
      { algorithm: 'aes256' }
    );
    const pfxDer = Buffer.from(forge.asn1.toDer(pfx).getBytes(), 'binary');
    pfxBase64 = pfxDer.toString('base64');

    dir = mkdtempSync(join(tmpdir(), 'teams-token-manager-'));
    const write = (name: string, content: string | Buffer) => {
      const path = join(dir, name);
      writeFileSync(path, content);
      return path;
    };

    certificateFiles = {
      keyThenCertificate: write('key-then-certificate.pem', pkcs8Key + certificatePem),
      certificateThenKey: write('certificate-then-key.pem', certificatePem + pkcs8Key),
      pkcs1Key: write('pkcs1-key.pem', privateKey.export({ type: 'pkcs1', format: 'pem' }).toString() + certificatePem),
      keyOnly: write('key-only.pem', pkcs8Key),
      certificateOnly: write('certificate-only.pem', certificatePem),
      encryptedKey: write(
        'encrypted-key.pem',
        privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'passphrase' }).toString() + certificatePem
      ),
      otherKey: write('other-key.pem', other.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() + certificatePem),
      pfx: write('certificate.pfx', pfxDer),
      missing: join(dir, 'missing.pem'),
    };
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    savedEnv = Object.fromEntries(ENV_VARS.map((name) => [name, process.env[name]]));
    ENV_VARS.forEach((name) => delete process.env[name]);
    log = recordingLogger();
    clients = [];
    managedIdentityClients = [];
    issuedTokens = {};
    spies = [];

    jest.mocked(ConfidentialClientApplication).mockReset().mockImplementation((config: Configuration) => {
      const kind = config.auth.clientSecret ? 'secret' : config.auth.clientCertificate ? 'certificate' : 'assertion';
      const acquireTokenByClientCredential = jest.fn(async () => authResult(issuedTokens[kind] ?? `${kind}-token`));
      const acquireTokenByUserFederatedIdentityCredential = jest.fn(async () => authResult(`${kind}-user-token`));
      clients.push({ auth: config.auth, acquireTokenByClientCredential, acquireTokenByUserFederatedIdentityCredential });
      return { acquireTokenByClientCredential, acquireTokenByUserFederatedIdentityCredential } as unknown as ConfidentialClientApplication;
    });

    jest.mocked(ManagedIdentityApplication).mockReset().mockImplementation((config) => {
      const acquireToken = jest.fn(async ({ resource }: { resource: string }) =>
        authResult(resource === 'api://AzureADTokenExchange' ? 'mi-assertion' : 'mi-token')
      );
      managedIdentityClients.push({ config, acquireToken });
      return { acquireToken } as unknown as ManagedIdentityApplication;
    });
  });

  afterEach(() => {
    spies.forEach((s) => s.mockRestore());
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  const create = (options: TokenManagerOptions) => new TokenManager(
    { clientId: 'test-client-id', tenantId: 'test-tenant-id', ...options },
    log.logger
  );

  describe('with a client secret', () => {
    it('uses the certificate for SharePoint and the secret for every other token', async () => {
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      expect((await tokenManager.getGraphToken())?.toString()).toBe('secret-token');
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');

      const [certificateClient] = clientsOfKind('certificate');
      expect(certificateClient.auth).toEqual({
        clientId: 'test-client-id',
        clientCertificate: { thumbprintSha256: thumbprint, privateKey: pkcs8Key },
        authority: 'https://login.microsoftonline.com/file-tenant',
      });
      expect(certificateClient.acquireTokenByClientCredential).toHaveBeenCalledWith({ scopes: [SCOPE] });
      expect(clientsOfKind('secret').flatMap((c) => c.acquireTokenByClientCredential.mock.calls)).not.toContainEqual([{ scopes: [SCOPE] }]);
    });

    it.each([
      ['system', undefined],
      ['managed-identity-client-id', { userAssignedClientId: 'managed-identity-client-id' }],
    ])('uses a federated identity credential for SharePoint when managedIdentityClientId is %p', async (managedIdentityClientId, idParams) => {
      const tokenManager = create({ clientSecret: 'secret', managedIdentityClientId });

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('assertion-token');

      const [assertionClient] = clientsOfKind('assertion');
      expect(assertionClient.auth).toEqual(expect.objectContaining({
        clientId: 'test-client-id',
        authority: 'https://login.microsoftonline.com/file-tenant',
      }));
      expect(assertionClient.acquireTokenByClientCredential).toHaveBeenCalledWith({ scopes: [SCOPE] });
      await expect((assertionClient.auth.clientAssertion as () => Promise<string>)()).resolves.toBe('mi-assertion');
      expect(managedIdentityClients[0].config).toEqual(expect.objectContaining({ managedIdentityIdParams: idParams }));
    });

    it('uses the managed identity for SharePoint when managedIdentityClientId is the app\'s own client id', async () => {
      const tokenManager = create({ clientSecret: 'secret', managedIdentityClientId: 'TEST-CLIENT-ID' });

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('mi-token');
      expect(managedIdentityClients[0].acquireToken).toHaveBeenCalledWith({ resource: 'https://contoso.sharepoint.com' });
      expect(clientsOfKind('assertion')).toHaveLength(0);
    });

    it('calls the token function for SharePoint and the secret for every other token', async () => {
      const token = jest.fn(async () => 'function-token');
      const tokenManager = create({ clientSecret: 'secret', token });

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      expect(token).not.toHaveBeenCalled();
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('function-token');
      expect(token).toHaveBeenCalledWith(SCOPE, 'file-tenant');
    });

    it('calls getAppToken on a token provider object for SharePoint', async () => {
      const getAppToken = jest.fn(async () => 'provider-token');
      const tokenManager = create({ clientSecret: 'secret', token: { getAppToken } });

      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('provider-token');
      expect(getAppToken).toHaveBeenCalledWith(SCOPE, 'file-tenant');
    });

    it.each([
      ['a federated identity credential over a certificate and a token function', 'system', true, 'assertion-token'],
      ['a federated identity credential over a token function', 'system', false, 'assertion-token'],
      ['the certificate over a token function', undefined, true, 'certificate-token'],
    ] as const)('prefers %s for SharePoint', async (_, managedIdentityClientId, withCertificate, expected) => {
      const token = jest.fn(async () => 'function-token');
      const tokenManager = create({
        clientSecret: 'secret',
        clientCertificatePath: withCertificate ? certificateFiles.keyThenCertificate : undefined,
        token,
        managedIdentityClientId,
      });

      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe(expected);
      expect(token).not.toHaveBeenCalled();
      expect(clientsOfKind('certificate')).toHaveLength(expected === 'certificate-token' ? 1 : 0);
    });

    it('uses the federated identity credential for SharePoint, and never the certificate, when both are set', async () => {
      const tokenManager = create({
        clientSecret: 'secret',
        clientCertificatePath: certificateFiles.keyThenCertificate,
        managedIdentityClientId: 'managed-identity-client-id',
      });

      expect(log.entries).toEqual([usingForSharePoint(credential('user-assigned FIC').name)]);
      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('assertion-token');
      expect(clientsOfKind('certificate')).toHaveLength(0);
      expect(requestedScopes()).toEqual([BOT_SCOPE, SCOPE]);
    });

    it('returns no SharePoint token, without logging, when nothing but the secret is set', async () => {
      const tokenManager = create({ clientSecret: 'secret' });
      expect(log.entries.splice(0)).toEqual([warnEntry(NO_SHAREPOINT_CREDENTIAL)]);

      expect(await tokenManager.getSharePointToken(SCOPE, 'file-tenant')).toBeNull();
      expect(await tokenManager.getSharePointToken(SCOPE, 'other-tenant')).toBeNull();
      expect(clients).toHaveLength(0);
      expect(log.entries).toEqual([]);

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
    });

    it('fails SharePoint tokens with the certificate\'s error, never falling back to the secret, and leaves other tokens working', async () => {
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.missing });

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toHaveProperty(
        'message',
        couldntLoad(PATH_SETTING, `the file ${certificateFiles.missing} doesn't exist`)
      );
      expect(requestedScopes()).toEqual([BOT_SCOPE]);
    });
  });

  describe('without a client secret', () => {
    it('uses the certificate only for SharePoint, and the bot\'s own managed identity for every other token, as in the release', async () => {
      const tokenManager = create({ clientCertificatePath: certificateFiles.keyThenCertificate });

      expect((await tokenManager.getBotToken())?.toString()).toBe('mi-token');
      expect((await tokenManager.getGraphToken())?.toString()).toBe('mi-token');
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');
      expect(clientsOfKind('secret')).toHaveLength(0);
      expect(clientsOfKind('certificate').flatMap((c) => c.acquireTokenByClientCredential.mock.calls)).toEqual([[{ scopes: [SCOPE] }]]);
    });

    it.each([
      ['a managed identity', {}, 'mi-token'],
      ['a system-assigned federated identity credential', { managedIdentityClientId: 'system' }, 'assertion-token'],
      ['a user-assigned federated identity credential', { managedIdentityClientId: 'managed-identity-client-id' }, 'assertion-token'],
      ['a token function', { token: async () => 'function-token' }, 'function-token'],
    ] as Array<[string, TokenManagerOptions, string]>)('uses %s for SharePoint, as for every other token', async (_, options, expected) => {
      const tokenManager = create(options);

      expect((await tokenManager.getBotToken())?.toString()).toBe(expected);
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe(expected);
      expect(log.messages('error')).toHaveLength(0);
    });

    it('returns no SharePoint token and logs nothing when no credentials are set', async () => {
      const tokenManager = new TokenManager({}, log.logger);

      expect(await tokenManager.getSharePointToken(SCOPE, 'file-tenant')).toBeNull();
      expect(log.messages('error')).toHaveLength(0);
      expect(log.messages('warn')).toHaveLength(0);
    });
  });

  describe('picks its credentials', () => {
    it.each<[string, () => TokenManagerOptions, MainCredentialKind, CredentialKind | undefined]>([
      ['a client secret', () => ({ clientSecret: 'secret' }), 'secret', undefined],
      [
        'a client secret and a certificate',
        () => ({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate }),
        'secret',
        'certificate',
      ],
      ['a client secret and a token function', () => ({ clientSecret: 'secret', token: tokenFunction }), 'secret', 'token function'],
      [
        'a client secret and another managed identity',
        () => ({ clientSecret: 'secret', managedIdentityClientId: 'managed-identity-client-id' }),
        'secret',
        'user-assigned FIC',
      ],
      [
        'a client secret and the system-assigned managed identity',
        () => ({ clientSecret: 'secret', managedIdentityClientId: 'system' }),
        'secret',
        'system-assigned FIC',
      ],
      [
        'a client secret and the bot\'s own managed identity',
        () => ({ clientSecret: 'secret', managedIdentityClientId: 'TEST-CLIENT-ID' }),
        'secret',
        'managed identity',
      ],
      [
        'a client secret, a token function and a certificate',
        () => ({ clientSecret: 'secret', token: tokenFunction, clientCertificatePath: certificateFiles.keyThenCertificate }),
        'secret',
        'certificate',
      ],
      // The managed identity setting comes first for file downloads, so the certificate isn't used.
      [
        'a client secret, a certificate and the system-assigned managed identity',
        () => ({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate, managedIdentityClientId: 'system' }),
        'secret',
        'system-assigned FIC',
      ],
      [
        'a client secret, a token function and the system-assigned managed identity',
        () => ({ clientSecret: 'secret', token: tokenFunction, managedIdentityClientId: 'system' }),
        'secret',
        'system-assigned FIC',
      ],
      [
        'a client secret, a token function and another managed identity',
        () => ({ clientSecret: 'secret', token: tokenFunction, managedIdentityClientId: 'managed-identity-client-id' }),
        'secret',
        'user-assigned FIC',
      ],
      [
        'a client secret, a token function, a certificate and the system-assigned managed identity',
        () => ({
          clientSecret: 'secret',
          token: tokenFunction,
          clientCertificatePath: certificateFiles.keyThenCertificate,
          managedIdentityClientId: 'system',
        }),
        'secret',
        'system-assigned FIC',
      ],
      // A certificate is only for file downloads, so with nothing else the bot uses its own managed identity, as in the release.
      ['a certificate', () => ({ clientCertificatePath: certificateFiles.keyThenCertificate }), 'managed identity', 'certificate'],
      ['a token function', () => ({ token: tokenFunction }), 'token function', 'token function'],
      [
        'a token function and a certificate',
        () => ({ token: tokenFunction, clientCertificatePath: certificateFiles.keyThenCertificate }),
        'token function',
        'certificate',
      ],
      // The main credential stays the token function, as in the release. File downloads use the managed identity setting.
      [
        'a token function and the system-assigned managed identity',
        () => ({ token: tokenFunction, managedIdentityClientId: 'system' }),
        'token function',
        'system-assigned FIC',
      ],
      [
        'a token function and another managed identity',
        () => ({ token: tokenFunction, managedIdentityClientId: 'managed-identity-client-id' }),
        'token function',
        'user-assigned FIC',
      ],
      [
        'a token function and the bot\'s own managed identity',
        () => ({ token: tokenFunction, managedIdentityClientId: 'test-client-id' }),
        'token function',
        'managed identity',
      ],
      ['the bot\'s own managed identity', () => ({ managedIdentityClientId: 'test-client-id' }), 'managed identity', 'managed identity'],
      [
        'the bot\'s own managed identity and a certificate',
        () => ({ managedIdentityClientId: 'test-client-id', clientCertificatePath: certificateFiles.keyThenCertificate }),
        'managed identity',
        'managed identity',
      ],
      [
        'another managed identity',
        () => ({ managedIdentityClientId: 'managed-identity-client-id' }),
        'user-assigned FIC',
        'user-assigned FIC',
      ],
      [
        'another managed identity and a certificate',
        () => ({ managedIdentityClientId: 'managed-identity-client-id', clientCertificatePath: certificateFiles.keyThenCertificate }),
        'user-assigned FIC',
        'user-assigned FIC',
      ],
      ['the system-assigned managed identity', () => ({ managedIdentityClientId: 'system' }), 'system-assigned FIC', 'system-assigned FIC'],
      [
        'the system-assigned managed identity and a certificate',
        () => ({ managedIdentityClientId: 'system', clientCertificatePath: certificateFiles.keyThenCertificate }),
        'system-assigned FIC',
        'system-assigned FIC',
      ],
      ['nothing but the client ID', () => ({}), 'managed identity', 'managed identity'],
      [
        'nothing but the client ID and a base64 certificate',
        () => ({ clientCertificateBase64: pfxBase64, clientCertificatePassword: PFX_PASSWORD }),
        'managed identity',
        'base64 certificate',
      ],
    ])('with %s', async (_, options, main, sharePoint) => {
      const tokenManager = create(options());

      expect(log.entries).toEqual([
        sharePoint ? usingForSharePoint(credential(sharePoint).name) : warnEntry(NO_SHAREPOINT_CREDENTIAL),
      ]);
      expect(log.debugMessages()).toEqual([RELEASE_DEBUG_LINE[main]]);
      expect(clients).toHaveLength(0);
      expect(managedIdentityClients).toHaveLength(0);

      expect((await tokenManager.getBotToken())?.toString()).toBe(credential(main).token);
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString() ?? null)
        .toBe(sharePoint ? credential(sharePoint).token : null);
      expect(log.entries).toHaveLength(1);
    });
  });

  describe('getAppToken', () => {
    it('returns the main credential\'s token for every scope, in the tenant asked for, and never uses the certificate', async () => {
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });
      log.entries.splice(0);

      expect((await tokenManager.getAppToken(SCOPE))?.toString()).toBe('secret-token');
      expect((await tokenManager.getAppToken(SHAREPOINT_APP_ID_SCOPE, 'other-tenant'))?.toString()).toBe('secret-token');
      expect((await tokenManager.getAppToken(GRAPH_SCOPE))?.toString()).toBe('secret-token');
      expect((await tokenManager.getAppToken(BOT_SCOPE, 'other-tenant'))?.toString()).toBe('secret-token');

      expect(clientsOfKind('secret').map((c) => [c.auth.authority, c.acquireTokenByClientCredential.mock.calls])).toEqual([
        ['https://login.microsoftonline.com/test-tenant-id', [[{ scopes: [SCOPE] }], [{ scopes: [GRAPH_SCOPE] }]]],
        ['https://login.microsoftonline.com/other-tenant', [[{ scopes: [SHAREPOINT_APP_ID_SCOPE] }], [{ scopes: [BOT_SCOPE] }]]],
      ]);
      expect(clientsOfKind('certificate')).toHaveLength(0);
      expect(log.entries).toEqual([]);
    });

    it.each<[string, (token: () => Promise<string>) => TokenManagerOptions]>([
      ['a token function', (token) => ({ token })],
      ['a token provider', (token) => ({ token: { getAppToken: token } })],
      ['a federated identity credential', () => ({ managedIdentityClientId: 'system' })],
      ['the bot\'s own managed identity', () => ({ managedIdentityClientId: 'test-client-id' })],
    ])('returns the secret\'s token for SharePoint scopes, and never asks %s set next to it', async (_, options) => {
      const token = jest.fn(tokenFunction);
      const tokenManager = create({ clientSecret: 'secret', ...options(token) });
      log.entries.splice(0);

      expect((await tokenManager.getAppToken(SCOPE, 'file-tenant'))?.toString()).toBe('secret-token');
      expect((await tokenManager.getAppToken(BOT_SCOPE, 'file-tenant'))?.toString()).toBe('secret-token');

      expect(requestedScopes()).toEqual([SCOPE, BOT_SCOPE]);
      expect(token).not.toHaveBeenCalled();
      expect(clientsOfKind('assertion')).toHaveLength(0);
      expect(managedIdentityClients).toHaveLength(0);
      expect(log.entries).toEqual([]);
    });

    it.each<[string, () => TokenManagerOptions, string]>([
      // A certificate is only for file downloads, so the bot uses its own managed identity, as in the release.
      ['a certificate', () => ({ clientCertificatePath: certificateFiles.keyThenCertificate }), 'mi-token'],
      ['a token function', () => ({ token: tokenFunction }), 'function-token'],
      ['a federated identity credential', () => ({ managedIdentityClientId: 'system' }), 'assertion-token'],
      ['the bot\'s own managed identity', () => ({}), 'mi-token'],
    ])('uses the main credential for every scope when %s is the only credential', async (_, options, expected) => {
      const tokenManager = create(options());
      log.entries.splice(0);

      expect((await tokenManager.getAppToken(SCOPE))?.toString()).toBe(expected);
      expect((await tokenManager.getAppToken(BOT_SCOPE))?.toString()).toBe(expected);
      expect(clientsOfKind('certificate')).toHaveLength(0);
      expect(log.entries).toEqual([]);
    });

    it('lets the main credential\'s error through, without a warning, as in the release', async () => {
      const tokenManager = create({ token: async () => { throw new Error('token function failed'); } });
      log.entries.splice(0);

      await expect(tokenManager.getAppToken(SCOPE)).rejects.toThrow('token function failed');
      expect(log.entries).toEqual([]);
    });

    it.each([
      ['appidacr', { appidacr: '1' }],
      ['azpacr', { azpacr: '1' }],
    ])('returns a token issued for a client secret for a SharePoint scope, warns once and counts each one, by its %s claim', async (_, claims) => {
      const issued = fakeJwt(claims);
      issuedTokens.secret = issued;
      const count = spy(jest.spyOn(diagnostics, 'recordTeamsBotAppTokenClientSecretSharePoint'));
      const tokenManager = create({ clientSecret: 'secret' });
      log.entries.splice(0);

      for (const scope of [SCOPE, SCOPE, SHAREPOINT_APP_ID_SCOPE, BOT_SCOPE, GRAPH_SCOPE]) {
        expect((await tokenManager.getAppToken(scope))?.toString()).toBe(issued);
      }

      expect(log.entries).toEqual([warnEntry(APP_TOKEN_CLIENT_SECRET_SHAREPOINT)]);
      expect(count).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['a token issued for a certificate', fakeJwt({ appidacr: '2' })],
      ['a token that isn\'t a JWT', 'opaque-token'],
      ['a token with neither claim', fakeJwt({ sub: 'not-a-real-subject' })],
      ['a token whose appidacr isn\'t a string', fakeJwt({ appidacr: 1 })],
    ])('neither warns nor counts %s', async (_, issued) => {
      issuedTokens.secret = issued;
      const count = spy(jest.spyOn(diagnostics, 'recordTeamsBotAppTokenClientSecretSharePoint'));
      const tokenManager = create({ clientSecret: 'secret' });
      log.entries.splice(0);

      expect((await tokenManager.getAppToken(SCOPE))?.toString()).toBe(issued);
      expect(log.entries).toEqual([]);
      expect(count).not.toHaveBeenCalled();
    });

    it('adds no token request, certificate load or token function call', async () => {
      issuedTokens.secret = fakeJwt({ appidacr: '1' });
      const token = jest.fn(tokenFunction);
      const tokenManager = create({
        clientSecret: 'secret',
        // Missing, so a load is never cached and any later attempt would show up.
        clientCertificatePath: certificateFiles.missing,
        token,
      });
      const load = spy(jest.spyOn(clientCertificate, 'loadClientCertificate'));

      await tokenManager.getAppToken(SCOPE);
      await tokenManager.getAppToken(SHAREPOINT_APP_ID_SCOPE, 'other-tenant');

      expect(requestedScopes()).toEqual([SCOPE, SHAREPOINT_APP_ID_SCOPE]);
      expect(load).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
      expect(clientsOfKind('certificate')).toHaveLength(0);
      expect(managedIdentityClients).toHaveLength(0);

      // The spy does see a load: the download helper tries the missing certificate again.
      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toThrow(certificateFiles.missing);
      expect(load).toHaveBeenCalledTimes(1);
    });

    it('adds no federated identity credential client', async () => {
      issuedTokens.secret = fakeJwt({ appidacr: '1' });
      const token = jest.fn(tokenFunction);
      const tokenManager = create({
        clientSecret: 'secret',
        clientCertificatePath: certificateFiles.missing,
        token,
        managedIdentityClientId: 'system',
      });
      const load = spy(jest.spyOn(clientCertificate, 'loadClientCertificate'));

      await tokenManager.getAppToken(SCOPE);
      await tokenManager.getAppToken(SHAREPOINT_APP_ID_SCOPE, 'other-tenant');

      expect(requestedScopes()).toEqual([SCOPE, SHAREPOINT_APP_ID_SCOPE]);
      expect(clientsOfKind('assertion')).toHaveLength(0);
      expect(managedIdentityClients).toHaveLength(0);
      expect(token).not.toHaveBeenCalled();

      // The download helper does create one, and still never loads the certificate.
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('assertion-token');
      expect(clientsOfKind('assertion')).toHaveLength(1);
      expect(load).not.toHaveBeenCalled();
      expect(token).not.toHaveBeenCalled();
    });

    it('still returns the token when counting it throws', async () => {
      const issued = fakeJwt({ appidacr: '1' });
      issuedTokens.secret = issued;
      spy(jest.spyOn(diagnostics, 'recordTeamsBotAppTokenClientSecretSharePoint')).mockImplementation(() => {
        throw new Error('the exporter failed');
      });
      const tokenManager = create({ clientSecret: 'secret' });

      expect((await tokenManager.getAppToken(SCOPE))?.toString()).toBe(issued);
    });

    it('is what the app token provider uses', async () => {
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });
      const provider = new AppTokenProvider(tokenManager);

      expect((await provider.getAppToken(SCOPE))?.toString()).toBe('secret-token');
      expect((await provider.getAppToken())?.toString()).toBe('secret-token');
      expect(requestedScopes()).toEqual([SCOPE, BOT_SCOPE]);
      expect(clientsOfKind('certificate')).toHaveLength(0);
    });

    it('is reached through app.tokenProvider, while the app gives its certificate settings to the download helper', async () => {
      const app = new App({
        httpServerAdapter: new TestAdapter(),
        logger: log.logger,
        clientId: 'test-client-id',
        clientSecret: 'secret',
        clientCertificateBase64: pfxBase64,
        clientCertificatePassword: PFX_PASSWORD,
        sendX5C: true,
      });

      expect(log.entries).toEqual(expect.arrayContaining([
        usingForSharePoint(`the certificate from ${BASE64_SETTING}`),
      ]));
      expect((await app.tokenProvider.getAppToken(SCOPE, 'file-tenant'))?.toString()).toBe('secret-token');
      expect(clientsOfKind('certificate')).toHaveLength(0);

      expect((await app['tokenManager'].getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');
      expect(clientsOfKind('certificate')[0].auth.clientCertificate).toStrictEqual({
        thumbprintSha256: thumbprint,
        privateKey: pkcs8Key,
        x5c: certificatePem,
      });
    });
  });

  describe('a file download that can\'t get a SharePoint token', () => {
    it.each<[string, () => TokenManagerOptions, () => [string, string]]>([
      [
        'the token function throws',
        () => ({ clientSecret: 'secret', token: async () => { throw new Error('token function failed'); } }),
        () => ['the token function', 'token function failed'],
      ],
      [
        'the certificate didn\'t load',
        () => ({ clientSecret: 'secret', clientCertificatePath: certificateFiles.missing }),
        () => [`the certificate from ${PATH_SETTING}`, couldntLoad(PATH_SETTING, `the file ${certificateFiles.missing} doesn't exist`)],
      ],
      [
        'the certificate is the only credential and didn\'t load',
        () => ({ clientCertificatePath: certificateFiles.missing }),
        () => [`the certificate from ${PATH_SETTING}`, couldntLoad(PATH_SETTING, `the file ${certificateFiles.missing} doesn't exist`)],
      ],
    ])('warns once, and lets the error through each time, when %s', async (_, options, failure) => {
      const tokenManager = create(options());
      log.entries.splice(0);
      const [sharePoint, reason] = failure();

      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toHaveProperty('message', reason);
      await expect(tokenManager.getSharePointToken(SCOPE, 'other-tenant')).rejects.toHaveProperty('message', reason);

      expect(log.entries).toEqual([downloadFailed(sharePoint, reason)]);
    });

    it('names a failure that isn\'t an Error by its value', async () => {
      const tokenManager = create({ clientSecret: 'secret', token: () => Promise.reject('plain failure') });
      log.entries.splice(0);

      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toBe('plain failure');

      expect(log.entries).toEqual([downloadFailed('the token function', 'plain failure')]);
    });

    it('warns once, and lets the error through each time, when the token function returns a value that isn\'t a JWT', async () => {
      // The rest of this file stubs JsonWebToken, and the stub accepts any value.
      const { JsonWebToken: RealJsonWebToken } = jest.requireActual('@microsoft/teams.api');
      const stub = jest.mocked(JsonWebToken).getMockImplementation();
      jest.mocked(JsonWebToken).mockImplementation((value: string) => new RealJsonWebToken(value));
      try {
        const tokenManager = create({ token: async () => 'opaque-token' });
        log.entries.splice(0);

        const error = await tokenManager.getSharePointToken(SCOPE, 'file-tenant').then(() => null, (err: unknown) => err);
        await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toBeInstanceOf(Error);

        expect(error).toBeInstanceOf(Error);
        expect(error).not.toBeInstanceOf(ClientSecretSharePointTokenError);
        expect(log.entries).toEqual([downloadFailed('the token function', (error as Error).message)]);
      } finally {
        jest.mocked(JsonWebToken).mockImplementation(stub);
      }
    });

    it('lets the token request\'s own error through, and names the certificate by its setting, when the certificate loaded', async () => {
      const error = new Error('AADSTS700027: The certificate isn\'t registered on the app.');
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });
      log.entries.splice(0);
      jest.mocked(ConfidentialClientApplication).mockImplementationOnce(() => ({
        acquireTokenByClientCredential: async () => { throw error; },
      }) as unknown as ConfidentialClientApplication);

      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toBe(error);
      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toBe(error);

      expect(log.entries).toEqual([downloadFailed(`the certificate from ${PATH_SETTING}`, error.message)]);
    });

    it.each<[string, TokenManagerOptions]>([
      ['a token provider next to a client secret', { clientSecret: 'secret', token: { getAppToken: async () => null } }],
      ['a token provider that\'s the only credential', { token: { getAppToken: async () => null } }],
    ])('warns once, and returns nothing each time, when %s returns nothing', async (_, options) => {
      const tokenManager = create(options);
      log.entries.splice(0);

      expect(await tokenManager.getSharePointToken(SCOPE, 'file-tenant')).toBeNull();
      expect(await tokenManager.getSharePointToken(SCOPE, 'other-tenant')).toBeNull();

      expect(log.entries).toEqual([downloadFailed('the token function', 'no token was returned')]);
    });

    it.each<[string, () => TokenManagerOptions, string | null]>([
      ['the certificate gets a token', () => ({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate }), 'certificate-token'],
      ['the token function gets a token', () => ({ clientSecret: 'secret', token: tokenFunction }), 'function-token'],
      ['a federated identity credential gets a token', () => ({ clientSecret: 'secret', managedIdentityClientId: 'system' }), 'assertion-token'],
      ['the bot\'s own managed identity gets a token', () => ({}), 'mi-token'],
      ['there\'s no SharePoint credential', () => ({ clientSecret: 'secret' }), null],
    ])('doesn\'t warn when %s', async (_, options, expected) => {
      const tokenManager = create(options());
      log.entries.splice(0);
      const download = async () => (await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString() ?? null;

      expect(await download()).toBe(expected);
      expect(await download()).toBe(expected);
      expect(log.entries).toEqual([]);
    });

    it('is kept apart from getAppToken, which never asks the failing credential or warns about it', async () => {
      const failure = 'token function failed';
      const token = jest.fn(async () => { throw new Error(failure); });
      const tokenManager = create({ clientSecret: 'secret', token });
      log.entries.splice(0);

      for (let i = 0; i < 2; i++) {
        expect((await tokenManager.getAppToken(SCOPE))?.toString()).toBe('secret-token');
        await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toHaveProperty('message', failure);
      }

      expect(token).toHaveBeenCalledTimes(2);
      expect(log.entries).toEqual([downloadFailed('the token function', failure)]);
    });
  });

  describe('at startup', () => {
    it.each<[string, () => FailedLoad]>([
      ['the certificate is the only credential and its file is missing', () => ({
        options: { clientCertificatePath: certificateFiles.missing },
        loadError: couldntLoad(PATH_SETTING, `the file ${certificateFiles.missing} doesn't exist`),
        sharePoint: `the certificate from ${PATH_SETTING}`,
        // The certificate is only for file downloads, so the bot's own managed identity still gets its tokens, as in the release.
        botToken: 'mi-token',
      })],
      ['the certificate is the only credential and its key needs a password', () => ({
        options: { clientCertificatePath: certificateFiles.encryptedKey },
        loadError: couldntLoad(PATH_SETTING, ENCRYPTED_KEY),
        sharePoint: `the certificate from ${PATH_SETTING}`,
        botToken: 'mi-token',
      })],
      ['the certificate file next to a client secret is missing', () => ({
        options: { clientSecret: 'secret', clientCertificatePath: certificateFiles.missing },
        loadError: couldntLoad(PATH_SETTING, `the file ${certificateFiles.missing} doesn't exist`),
        sharePoint: `the certificate from ${PATH_SETTING}`,
        botToken: 'secret-token',
      })],
      ['the base64 certificate next to a client secret isn\'t base64', () => ({
        options: { clientSecret: 'secret', clientCertificateBase64: 'not base64!' },
        loadError: couldntLoad(BASE64_SETTING, `${BASE64_SETTING} isn't valid base64`),
        sharePoint: `the certificate from ${BASE64_SETTING}`,
        botToken: 'secret-token',
      })],
      ['the PFX next to a client secret has the wrong password', () => ({
        options: { clientSecret: 'secret', clientCertificateBase64: pfxBase64, clientCertificatePassword: 'wrong-password' },
        loadError: couldntLoad(BASE64_SETTING, WRONG_PASSWORD),
        sharePoint: `the certificate from ${BASE64_SETTING}`,
        botToken: 'secret-token',
      })],
      ['the PFX next to a client secret needs a password and none is set', () => ({
        options: { clientSecret: 'secret', clientCertificateBase64: pfxBase64 },
        loadError: couldntLoad(BASE64_SETTING, ENCRYPTED_KEY),
        sharePoint: `the certificate from ${BASE64_SETTING}`,
        botToken: 'secret-token',
      })],
      ['the PFX next to a client secret needs node-forge and it isn\'t installed', () => {
        spy(jest.spyOn(nodeForge, 'loadNodeForge')).mockImplementation(() => {
          throw new Error(NODE_FORGE_MISSING, { cause: new Error('Cannot find module \'node-forge\'') });
        });
        return {
          options: { clientSecret: 'secret', clientCertificateBase64: pfxBase64, clientCertificatePassword: PFX_PASSWORD },
          loadError: couldntLoad(BASE64_SETTING, NODE_FORGE_MISSING.replace(/\.$/, '')),
          sharePoint: `the certificate from ${BASE64_SETTING}`,
          botToken: 'secret-token',
        };
      }],
    ])('logs one error, with no line saying the certificate is used, and doesn\'t throw, when %s', async (_, failedLoad) => {
      const { options, loadError, sharePoint, botToken } = failedLoad();
      const tokenManager = create(options);

      expect(log.entries).toEqual([errorEntry(`${loadError}. ${DOWNLOADS_WONT_GET_TOKENS}`)]);

      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toHaveProperty('message', loadError);
      expect((await tokenManager.getBotToken())?.toString()).toBe(botToken);
      expect((await tokenManager.getAppToken(SCOPE))?.toString()).toBe(botToken);
      expect(log.entries.slice(1)).toEqual([downloadFailed(sharePoint, loadError)]);
    });

    it('tries the certificate again on the next token request when it didn\'t load', async () => {
      const path = join(dir, 'shows-up-later.pem');
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: path });

      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toThrow(`the file ${path} doesn't exist`);
      writeFileSync(path, pkcs8Key + certificatePem);

      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');
      expect(log.messages('error')).toHaveLength(1);
    });

    it('warns when both certificate settings are set, and uses the path', async () => {
      const tokenManager = create({
        clientSecret: 'secret',
        clientCertificatePath: certificateFiles.keyThenCertificate,
        clientCertificateBase64: 'not base64!',
      });

      expect(log.entries).toEqual([
        warnEntry(BOTH_CERTIFICATE_SETTINGS),
        usingForSharePoint(`the certificate from ${PATH_SETTING}`),
      ]);
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');
    });

    it('logs both settings, then the load error', () => {
      create({
        clientSecret: 'secret',
        clientCertificatePath: certificateFiles.missing,
        clientCertificateBase64: pfxBase64,
        clientCertificatePassword: PFX_PASSWORD,
      });

      expect(log.entries).toEqual([
        warnEntry(BOTH_CERTIFICATE_SETTINGS),
        errorEntry(`${couldntLoad(PATH_SETTING, `the file ${certificateFiles.missing} doesn't exist`)}. ${DOWNLOADS_WONT_GET_TOKENS}`),
      ]);
    });

    it('neither loads the certificate nor logs about it when managedIdentityClientId is set', async () => {
      const tokenManager = create({
        clientSecret: 'secret',
        clientCertificatePath: certificateFiles.missing,
        clientCertificateBase64: 'not base64!',
        managedIdentityClientId: 'system',
      });

      expect(log.entries).toEqual([usingForSharePoint(credential('system-assigned FIC').name)]);
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('assertion-token');
      expect(clientsOfKind('certificate')).toHaveLength(0);
      expect(log.entries).toHaveLength(1);
    });

    it('has no credentials, and logs nothing, without a client ID', async () => {
      const tokenManager = new TokenManager({ clientSecret: 'secret', clientCertificatePath: certificateFiles.missing }, log.logger);

      expect(tokenManager.credentials).toBeUndefined();
      expect(await tokenManager.getBotToken()).toBeNull();
      expect(await tokenManager.getAppToken(SCOPE)).toBeNull();
      expect(await tokenManager.getSharePointToken(SCOPE, 'file-tenant')).toBeNull();
      expect(log.entries).toEqual([]);
      expect(clients).toHaveLength(0);
    });

    it('never logs the secret, a password or the key', async () => {
      const tokenManagers = [
        create({ clientSecret: 'secret-value' }),
        create({ clientSecret: 'secret-value', clientCertificateBase64: pfxBase64, clientCertificatePassword: PFX_PASSWORD }),
        create({ clientSecret: 'secret-value', clientCertificateBase64: pfxBase64, clientCertificatePassword: 'wrong-password' }),
        create({ clientCertificatePath: certificateFiles.encryptedKey, clientCertificatePassword: 'passphrase' }),
        create({ clientCertificatePath: certificateFiles.encryptedKey, clientCertificatePassword: 'wrong-passphrase' }),
      ];
      for (const tokenManager of tokenManagers) {
        await tokenManager.getAppToken(SCOPE).catch(() => undefined);
        await tokenManager.getSharePointToken(SCOPE, 'file-tenant').catch(() => undefined);
      }

      // Warnings: the missing SharePoint credential, and a failed download for each certificate that doesn't load.
      expect(log.messages('error')).toHaveLength(2);
      expect(log.messages('warn')).toHaveLength(3);
      const logged = log.entries.map((e) => e.message).join('\n');
      for (const value of ['secret-value', PFX_PASSWORD, 'wrong-password', 'passphrase', 'PRIVATE KEY', pfxBase64]) {
        expect(logged).not.toContain(value);
      }
    });

    it('never logs the certificate\'s thumbprint', () => {
      create({ clientCertificatePath: certificateFiles.keyThenCertificate });

      expect(log.entries[0].message).toMatch(/^Using the certificate from /);
      const logged = log.entries.map((e) => e.message).join('\n').toUpperCase();
      expect(logged).not.toContain(sha1Thumbprint);
      expect(logged).not.toContain(thumbprint);
    });
  });

  describe('the certificate chain (x5c)', () => {
    const clientCertificateFor = async (options: TokenManagerOptions) => {
      const tokenManager = create({ clientCertificatePath: certificateFiles.keyThenCertificate, ...options });
      await tokenManager.getSharePointToken(SCOPE, 'file-tenant');
      return clientsOfKind('certificate')[0].auth.clientCertificate;
    };

    it('isn\'t sent by default', async () => {
      expect(await clientCertificateFor({})).toStrictEqual({ thumbprintSha256: thumbprint, privateKey: pkcs8Key });
    });

    it('is sent when sendX5C is true', async () => {
      expect(await clientCertificateFor({ sendX5C: true })).toStrictEqual({
        thumbprintSha256: thumbprint,
        privateKey: pkcs8Key,
        x5c: certificatePem,
      });
    });

    it.each(['true', 'TRUE', ' True '])('is sent when SEND_X5C is %p', async (value) => {
      process.env.SEND_X5C = value;

      expect((await clientCertificateFor({}))?.x5c).toBe(certificatePem);
    });

    it.each(['false', '1', 'yes', ''])('isn\'t sent when SEND_X5C is %p', async (value) => {
      process.env.SEND_X5C = value;

      expect(await clientCertificateFor({})).not.toHaveProperty('x5c');
    });

    it.each([
      [false, 'true'],
      [true, 'false'],
    ])('follows sendX5C %p over SEND_X5C %p', async (sendX5C, value) => {
      process.env.SEND_X5C = value;

      expect((await clientCertificateFor({ sendX5C }))?.x5c).toBe(sendX5C ? certificatePem : undefined);
    });
  });

  describe('settings from the environment', () => {
    it('reads CLIENT_CERTIFICATE_PATH', async () => {
      process.env.CLIENT_ID = 'env-client-id';
      process.env.CLIENT_SECRET = 'env-secret';
      process.env.CLIENT_CERTIFICATE_PATH = certificateFiles.keyThenCertificate;
      const tokenManager = new TokenManager({}, log.logger);

      expect((await tokenManager.getBotToken())?.toString()).toBe('secret-token');
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');
      expect(clientsOfKind('certificate')[0].auth.clientId).toBe('env-client-id');
    });

    it('reads CLIENT_CERTIFICATE_BASE64 and CLIENT_CERTIFICATE_PASSWORD', async () => {
      process.env.CLIENT_ID = 'env-client-id';
      process.env.CLIENT_SECRET = 'env-secret';
      process.env.CLIENT_CERTIFICATE_BASE64 = pfxBase64;
      process.env.CLIENT_CERTIFICATE_PASSWORD = PFX_PASSWORD;
      const tokenManager = new TokenManager({}, log.logger);

      expect(log.entries).toEqual([
        usingForSharePoint(`the certificate from ${BASE64_SETTING}`),
      ]);
      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('certificate-token');
      expect(clientsOfKind('certificate')[0].auth.clientId).toBe('env-client-id');
    });

    it('prefers clientCertificatePath to CLIENT_CERTIFICATE_PATH', () => {
      process.env.CLIENT_CERTIFICATE_PATH = certificateFiles.missing;
      create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });

      expect(log.entries).toEqual([
        usingForSharePoint(`the certificate from ${PATH_SETTING}`),
      ]);
    });

    it('prefers clientCertificateBase64 and clientCertificatePassword to their environment variables', () => {
      process.env.CLIENT_CERTIFICATE_BASE64 = 'not base64!';
      process.env.CLIENT_CERTIFICATE_PASSWORD = 'wrong-password';
      create({ clientSecret: 'secret', clientCertificateBase64: pfxBase64, clientCertificatePassword: PFX_PASSWORD });

      expect(log.entries).toEqual([
        usingForSharePoint(`the certificate from ${BASE64_SETTING}`),
      ]);
    });
  });

  describe('agentic tokens', () => {
    it('get the user token with the client secret when a certificate is also set', async () => {
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });

      expect((await tokenManager.getAgenticUserToken('target-scope', 'agentic-app-id', 'agentic-user-id', 'agentic-tenant'))?.toString())
        .toBe('assertion-user-token');

      const [agenticClient] = clientsOfKind('assertion');
      expect(agenticClient.auth.clientId).toBe('agentic-app-id');
      expect(agenticClient.auth.authority).toBe('https://login.microsoftonline.com/agentic-tenant');
      expect(agenticClient.acquireTokenByClientCredential.mock.calls).toEqual([[{ scopes: [TOKEN_EXCHANGE_SCOPE] }]]);
      expect(agenticClient.acquireTokenByUserFederatedIdentityCredential.mock.calls).toEqual([[{
        scopes: ['target-scope'],
        assertion: 'assertion-token',
        userObjectId: 'agentic-user-id',
        clientAssertion: 'secret-token',
      }]]);

      const [secretClient] = clientsOfKind('secret');
      expect(secretClient.auth.authority).toBe('https://login.microsoftonline.com/agentic-tenant');
      expect(secretClient.acquireTokenByClientCredential.mock.calls).toEqual([[{ scopes: [TOKEN_EXCHANGE_SCOPE], fmiPath: 'agentic-app-id' }]]);
      expect(clientsOfKind('certificate')).toHaveLength(0);
    });

    it('get the app token with the client secret when a certificate is also set', async () => {
      const tokenManager = create({ clientSecret: 'secret', clientCertificatePath: certificateFiles.keyThenCertificate });

      expect((await tokenManager.getAgenticAppToken('target-scope', 'agentic-app-id', 'agentic-tenant'))?.toString()).toBe('assertion-token');
      await expect((clientsOfKind('assertion')[0].auth.clientAssertion as () => Promise<string>)()).resolves.toBe('secret-token');

      expect(clientsOfKind('secret')[0].acquireTokenByClientCredential.mock.calls).toEqual([
        [{ scopes: [TOKEN_EXCHANGE_SCOPE], fmiPath: 'agentic-app-id' }],
      ]);
      expect(clientsOfKind('certificate')).toHaveLength(0);
    });

    it.each<[string, () => TokenManagerOptions]>([
      ['only a certificate is set', () => ({ clientCertificatePath: certificateFiles.keyThenCertificate })],
      [
        'the bot\'s own managed identity and a certificate are set',
        () => ({ managedIdentityClientId: 'test-client-id', clientCertificatePath: certificateFiles.keyThenCertificate }),
      ],
    ])('still need a client secret when %s', async (_, options) => {
      const tokenManager = create(options());

      await expect(tokenManager.getAgenticUserToken('target-scope', 'agentic-app-id', 'agentic-user-id', 'agentic-tenant'))
        .rejects.toThrow('AgenticUser tokens require ClientCredentials');
      await expect(tokenManager.getAgenticAppToken('target-scope', 'agentic-app-id', 'agentic-tenant'))
        .rejects.toThrow('AgenticApp tokens require ClientCredentials');
      expect(clients).toHaveLength(0);
      expect(managedIdentityClients).toHaveLength(0);
    });

    it('come from the token provider when a certificate is also set', async () => {
      const provider = {
        getAppToken: jest.fn(async () => 'provider-token'),
        getAgenticUserToken: jest.fn(async () => 'agentic-user-token'),
        getAgenticAppToken: jest.fn(async () => 'agentic-app-token'),
      };
      const tokenManager = create({ token: provider, clientCertificatePath: certificateFiles.keyThenCertificate });

      expect((await tokenManager.getAgenticUserToken('target-scope', 'agentic-app-id', 'agentic-user-id', 'agentic-tenant'))?.toString())
        .toBe('agentic-user-token');
      expect((await tokenManager.getAgenticAppToken('target-scope', 'agentic-app-id', 'agentic-tenant'))?.toString()).toBe('agentic-app-token');

      expect(provider.getAgenticUserToken.mock.calls).toEqual([['target-scope', 'agentic-app-id', 'agentic-user-id', 'agentic-tenant']]);
      expect(provider.getAgenticAppToken.mock.calls).toEqual([['target-scope', 'agentic-app-id', 'agentic-tenant']]);
      expect(provider.getAppToken).not.toHaveBeenCalled();
      expect(clients).toHaveLength(0);
    });
  });

  describe('a SharePoint token issued for a client secret', () => {
    it.each([
      ['appidacr', { appidacr: '1' }],
      ['azpacr', { azpacr: '1' }],
    ])('isn\'t returned, and warns once with no download-failure warning, when its %s claim says so', async (_, claims) => {
      const issued = fakeJwt(claims);
      const tokenManager = create({ token: async () => issued });

      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toBeInstanceOf(ClientSecretSharePointTokenError);
      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toBeInstanceOf(ClientSecretSharePointTokenError);

      expect(log.messages('warn')).toEqual([CLIENT_SECRET_SHAREPOINT_TOKEN]);
    });

    it.each([
      ['a certificate-issued token', fakeJwt({ appidacr: '2' })],
      ['a token with neither claim', fakeJwt({ sub: 'not-a-real-subject' })],
      ['a token whose appidacr isn\'t a string', fakeJwt({ appidacr: 1 })],
    ])('causes no warning for %s', async (_, issued) => {
      const tokenManager = create({ token: async () => issued });

      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe(issued);
      expect(log.messages('warn')).toHaveLength(0);
    });

    it('is no longer requested once a federated identity credential is set next to the token function', async () => {
      const issued = fakeJwt({ appidacr: '1' });
      const token = jest.fn(async () => issued);
      const tokenManager = create({ token, managedIdentityClientId: 'system' });

      expect((await tokenManager.getSharePointToken(SCOPE, 'file-tenant'))?.toString()).toBe('assertion-token');
      expect(token).not.toHaveBeenCalled();
      expect((await tokenManager.getBotToken())?.toString()).toBe(issued);
      expect(log.messages('warn')).toHaveLength(0);
    });
  });

  describe('the certificate file', () => {
    it.each<[string, () => TokenManagerOptions]>([
      ['the certificate before the key', () => ({ clientCertificatePath: certificateFiles.certificateThenKey })],
      ['a PKCS#1 key', () => ({ clientCertificatePath: certificateFiles.pkcs1Key })],
      [
        'an encrypted key and its password',
        () => ({ clientCertificatePath: certificateFiles.encryptedKey, clientCertificatePassword: 'passphrase' }),
      ],
      ['a PFX and its password', () => ({ clientCertificatePath: certificateFiles.pfx, clientCertificatePassword: PFX_PASSWORD })],
      ['a base64 PFX and its password', () => ({ clientCertificateBase64: pfxBase64, clientCertificatePassword: PFX_PASSWORD })],
    ])('is read with %s', async (_, options) => {
      const tokenManager = create(options());

      await tokenManager.getSharePointToken(SCOPE, 'file-tenant');

      expect(clientsOfKind('certificate')[0].auth.clientCertificate).toStrictEqual({ thumbprintSha256: thumbprint, privateKey: pkcs8Key });
    });

    it.each<[string, CertificateFile, string | undefined, string]>([
      ['has no certificate', 'keyOnly', undefined, 'the file has no certificate'],
      ['has no private key', 'certificateOnly', undefined, 'the file has no private key'],
      ['has an encrypted private key and no password', 'encryptedKey', undefined, ENCRYPTED_KEY],
      ['has an encrypted private key and the wrong password', 'encryptedKey', 'wrong-password', WRONG_PASSWORD],
      ['has a private key from another certificate', 'otherKey', undefined, 'none of the certificates in the file matches the private key'],
      ['is a PFX and the password is wrong', 'pfx', 'wrong-password', WRONG_PASSWORD],
    ])('is rejected, without its contents in the error, when it %s', async (_, file, clientCertificatePassword, reason) => {
      const tokenManager = create({ clientCertificatePath: certificateFiles[file], clientCertificatePassword });
      const loadError = couldntLoad(PATH_SETTING, reason);

      expect(log.entries).toEqual([errorEntry(`${loadError}. ${DOWNLOADS_WONT_GET_TOKENS}`)]);
      await expect(tokenManager.getSharePointToken(SCOPE, 'file-tenant')).rejects.toHaveProperty('message', loadError);
      expect(clients).toHaveLength(0);
    });

    it('is read once, when the token manager is made, and a client is made once per tenant', async () => {
      const path = join(dir, 'read-once.pem');
      writeFileSync(path, pkcs8Key + certificatePem);
      const tokenManager = create({ clientCertificatePath: path });
      rmSync(path);

      await tokenManager.getSharePointToken(SCOPE, 'file-tenant');
      await tokenManager.getSharePointToken(SCOPE, 'file-tenant');
      await tokenManager.getSharePointToken(SCOPE, 'other-tenant');

      expect(clientsOfKind('certificate').map((c) => c.auth.authority)).toEqual([
        'https://login.microsoftonline.com/file-tenant',
        'https://login.microsoftonline.com/other-tenant',
      ]);
    });
  });
});

describe('isSharePointScope', () => {
  it.each([
    'https://contoso.sharepoint.com/.default',
    'https://contoso-my.sharepoint.com/.default',
    'https://contoso.sharepoint.us/.default',
    'https://contoso.sharepoint-mil.us/.default',
    'https://contoso.sharepoint.cn/.default',
    'HTTPS://CONTOSO.SHAREPOINT.COM/.DEFAULT',
    'https://contoso.sharepoint.com./.default',
    'http://contoso.sharepoint.com/.default',
    'https://contoso.sharepoint.com',
    'https://contoso.sharepoint.com:443/.default',
    '00000003-0000-0ff1-ce00-000000000000',
    '00000003-0000-0ff1-ce00-000000000000/.default',
    'api://00000003-0000-0ff1-ce00-000000000000/.default',
    '00000003-0000-0FF1-CE00-000000000000/.default',
    '00000003-0000-0ff1-ce00-000000000000/contoso.sharepoint.com@tenant-id',
  ])('is true for %p', (scope) => {
    expect(isSharePointScope(scope)).toBe(true);
  });

  it.each([
    'https://sharepoint.com/.default',
    'https://contoso.sharepoint.com.evil.com/.default',
    'https://contososharepoint.com/.default',
    'https://evil.com/contoso.sharepoint.com/.default',
    'https://contoso.sharepoint.com@evil.com/.default',
    'ftp://contoso.sharepoint.com/.default',
    'contoso.sharepoint.com/.default',
    '00000003-0000-0ff1-ce00-0000000000001/.default',
    'x-api://00000003-0000-0ff1-ce00-000000000000/.default',
    'https://graph.microsoft.com/.default',
    '00000003-0000-0000-c000-000000000000/.default',
    'https://api.botframework.com/.default',
    'api://botid',
    '',
  ])('is false for %p', (scope) => {
    expect(isSharePointScope(scope)).toBe(false);
  });
});
