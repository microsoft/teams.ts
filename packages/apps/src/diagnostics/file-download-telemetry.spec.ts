// Telemetry for the file download helper and getAppToken, read through the OpenTelemetry SDK with
// in-memory exporters. The attribute names and values are written out in full, because Python and
// .NET use the same ones. The span and metric names follow this SDK's `microsoft.teams.` prefix.
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { createServer as createHttpServer } from 'node:http';
import https from 'node:https';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import { type AuthenticationResult, type Configuration, ConfidentialClientApplication, ManagedIdentityApplication } from '@azure/msal-node';
import { type Attributes, context, metrics, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { BasicTracerProvider, InMemorySpanExporter, type ReadableSpan, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import forge from 'node-forge';

import { Client as HttpClient, type ILogger } from '@microsoft/teams.common';

import type { FileFetch, FileFetchTarget, openFileStream, OpenFileStreamOptions, SharePointCredential } from '../files/download';
import type { TokenManagerOptions } from '../token-manager';

jest.mock('@azure/msal-node');

const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret-value';
const CONFIGURED_TENANT = 'configured-tenant-id';
const ATTACHMENT_TENANT = 'attachment-tenant-id';
const CONVERSATION_TENANT = 'conversation-tenant-id';
const PFX_PASSWORD = 'test-pfx-password';
const PRE_AUTHORIZED_VALUE = 'test-pre-authorized-value';
const SHAREPOINT_ORIGIN = 'https://contoso.sharepoint.com';
const DOWNLOAD_URL = `${SHAREPOINT_ORIGIN}/personal/user_contoso_com/_layouts/15/download.aspx?UniqueId=test-item-id`;
/** Only a pre-authorized URL is sent without a SharePoint token. */
const PRE_AUTHORIZED_URL = `${DOWNLOAD_URL}&tempauth=${PRE_AUTHORIZED_VALUE}`;
const CONTENT_URL = `${SHAREPOINT_ORIGIN}/personal/user_contoso_com/Documents/report.pdf`;
const SHAREPOINT_SCOPE = `${SHAREPOINT_ORIGIN}/.default`;
const SHAREPOINT_APP_ID_SCOPE = '00000003-0000-0ff1-ce00-000000000000/.default';
const GRAPH_SCOPE = 'https://graph.microsoft.com/.default';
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

const SCOPE_NAME = 'Microsoft.Teams.Apps';
const DOWNLOAD_SPAN = 'microsoft.teams.files.download';
const OUTBOUND_SPAN = 'microsoft.teams.auth.outbound';
const CREDENTIALS_GAUGE = 'microsoft.teams.auth.credentials';
const APP_TOKEN_COUNTER = 'microsoft.teams.auth.app_token.client_secret_sharepoint';
const DOWNLOAD_COUNTER = 'microsoft.teams.files.download.requests';

/** Every value the gauge may report, so no setting's value can reach it. */
const GAUGE_VALUES: Record<string, string[]> = {
  'auth.credential.use': ['main', 'sharepoint'],
  'auth.credential.kind': ['client_secret', 'certificate', 'federated_identity', 'managed_identity', 'token_function', 'none'],
  'auth.certificate.source': ['pem', 'pfx', 'base64'],
};

const APP_TOKEN_CLIENT_SECRET_SHAREPOINT =
  'getAppToken returned a token issued for a client secret for a SharePoint scope. SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  'To download a file, use the file helpers on ctx.files, which get the SharePoint token with a certificate, ' +
  'a federated identity credential or a managed identity.';

type LogEntry = { level: string; message: string };
type ClientKind = 'secret' | 'certificate' | 'assertion';
type Point = { attributes: Attributes; value: unknown };
type FetchCall = { url: string; authorization?: string };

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

/** A JWT-shaped SharePoint token with the given claims, unless `aud` overrides it. Only its claims are read. */
function fakeJwt(claims: Record<string, unknown>) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ aud: '00000003-0000-0ff1-ce00-000000000000', ...claims })}.signature`;
}

function recordingLogger() {
  const entries: LogEntry[] = [];
  const record = (level: string) => (...msg: unknown[]) => entries.push({ level, message: msg.join(' ') });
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
    messages: (level: string) => entries.filter((e) => e.level === level).map((e) => e.message),
    clear: () => {
      entries.length = 0;
    },
  };
}

/** The token each kind of credential gets. Only a client secret's has `appidacr` 1. */
const TOKENS = {
  secret: fakeJwt({ appidacr: '1', issuedFor: 'secret' }),
  certificate: fakeJwt({ appidacr: '2', issuedFor: 'certificate' }),
  assertion: fakeJwt({ appidacr: '2', issuedFor: 'assertion' }),
  managedIdentity: fakeJwt({ appidacr: '2', issuedFor: 'managed identity' }),
  tokenFunction: fakeJwt({ azpacr: '2', issuedFor: 'token function' }),
};

const authResult = (accessToken: string) => ({ accessToken } as AuthenticationResult);
const tokenFunction = jest.fn(async (_scope: string | string[], _tenantId?: string) => TOKENS.tokenFunction);

/**
 * Loads modules fresh, so the instruments the diagnostics helpers cache bind to
 * this test's meter provider, and the gauge starts with no credentials.
 */
async function isolated<T>(load: () => Promise<T>): Promise<T> {
  let loaded: T | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = await load();
  });
  return loaded as T;
}

/** Reads metrics when a test calls collect(). */
class TestMetricReader extends MetricReader {
  protected async onShutdown(): Promise<void> {
    // Nothing to release.
  }

  protected async onForceFlush(): Promise<void> {
    // Nothing is buffered.
  }
}

/** A fetch that records each request, then answers with `outcome`: a status, or an error to throw. */
function fakeFetch(outcome: number | Error = 200) {
  const calls: FetchCall[] = [];
  const fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, authorization: init?.headers?.Authorization });
    if (outcome instanceof Error) {
      throw outcome;
    }

    return new Response(outcome === 200 ? 'file bytes' : null, { status: outcome });
  };
  return { fetch, calls };
}

/** A fetch that records each request, then answers with this status, headers and body. */
function answeringFetch(status: number, { headers, body }: { headers?: Record<string, string>; body?: string } = {}) {
  const calls: FetchCall[] = [];
  const fetch = async (url: string, init?: { headers?: Record<string, string> }) => {
    calls.push({ url, authorization: init?.headers?.Authorization });
    return new Response(body ?? null, { status, headers });
  };
  return { fetch, calls };
}

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const HTML_TYPE = { 'content-type': 'text/html; charset=utf-8' };
const JSON_TYPE = { 'content-type': 'application/json' };
const SERVICE_MESSAGE = 'test-service-message-about-the-file';

/** A synthetic pre-authorized value that expires `ms` from now, with only an `exp` claim. */
function expiryIn(ms: number) {
  const exp = Buffer.from(JSON.stringify({ exp: Math.floor((Date.now() + ms) / 1000) })).toString('base64url');
  return `x.${exp}.x`;
}

const urlWithExpiry = (expiry: string) => `${DOWNLOAD_URL}&tempauth=${expiry}`;
const jsonError = (code: string) => JSON.stringify({ error: { code, message: SERVICE_MESSAGE } });

/**
 * The attributes on the download span and the request counter. `status: null` is a request that threw.
 * A `stopped` download sent no request, so it has no status.
 */
function requestAttributes(
  { reason, kind = 'certificate', status = 200, preAuthorized = false, stopped = false }:
  { reason?: string; kind?: string; status?: number | null; preAuthorized?: boolean; stopped?: boolean } = {}
): Attributes {
  return {
    'files.download.token': reason ? 'not_sent' : 'sent',
    'files.download.url.pre_authorized': preAuthorized,
    'files.download.stopped': stopped,
    ...(reason ? { 'files.download.no_token_reason': reason } : {}),
    'auth.credential.kind': kind,
    ...(status === null || stopped ? {} : { 'http.response.status_code': status }),
  };
}

/** The attributes on the auth.outbound span. */
function outboundAttributes(
  { result = 'acquired', kind = 'certificate', tenant = 'attachment', errorCode }:
  { result?: string; kind?: string; tenant?: string; errorCode?: string } = {}
): Attributes {
  return {
    'auth.flow': 'app_only',
    'auth.credential.use': 'sharepoint',
    'auth.scope': SHAREPOINT_SCOPE,
    'auth.tenant.source': tenant,
    'auth.credential.kind': kind,
    'auth.token.result': result,
    ...(errorCode ? { 'auth.error.code': errorCode } : {}),
  };
}

/** The gauge's points: the bot's main credential, and the download helper's SharePoint credential. */
function credentialPoints(main: string, sharePoint: string, source?: string): Point[] {
  return [
    { attributes: { 'auth.credential.use': 'main', 'auth.credential.kind': main }, value: 1 },
    {
      attributes: {
        'auth.credential.use': 'sharepoint',
        'auth.credential.kind': sharePoint,
        ...(source ? { 'auth.certificate.source': source } : {}),
      },
      value: 1,
    },
  ];
}

const tokenReturning = (value: string | undefined) =>
  jest.fn(async (_scope: string, _tenantId: string): Promise<string | undefined> => value);
const tokenThrowing = (error: Error) =>
  jest.fn(async (_scope: string, _tenantId: string): Promise<string | undefined> => {
    throw error;
  });

describe('file download and getAppToken telemetry', () => {
  const exporter = new InMemorySpanExporter();
  const tracerProvider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });

  let reader: TestMetricReader;
  let meterProvider: MeterProvider;
  let dir: string;
  let pfxBase64: string;
  let certificateFiles: { pem: string; pfx: string; missing: string };
  let savedEnv: Record<string, string | undefined>;
  let log: ReturnType<typeof recordingLogger>;
  let clients: ClientKind[];
  let requests: Array<{ kind: ClientKind; scope: string; tenant?: string }>;
  /** An error a kind of client throws instead of returning a token. */
  let failures: Partial<Record<ClientKind, Error>>;

  beforeAll(() => {
    trace.setGlobalTracerProvider(tracerProvider);
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());

    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const certificatePem = toPem('CERTIFICATE', selfSignedCertificate(publicKey, privateKey));
    const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const pfx = forge.pkcs12.toPkcs12Asn1(
      forge.pki.privateKeyFromPem(keyPem),
      forge.pki.certificateFromPem(certificatePem),
      PFX_PASSWORD,
      { algorithm: 'aes256' }
    );
    const pfxDer = Buffer.from(forge.asn1.toDer(pfx).getBytes(), 'binary');
    pfxBase64 = pfxDer.toString('base64');

    dir = mkdtempSync(join(tmpdir(), 'teams-telemetry-'));
    certificateFiles = {
      pem: join(dir, 'certificate.pem'),
      pfx: join(dir, 'certificate.pfx'),
      missing: join(dir, 'missing.pem'),
    };
    writeFileSync(certificateFiles.pem, keyPem + certificatePem);
    writeFileSync(certificateFiles.pfx, pfxDer);
  });

  afterAll(async () => {
    await tracerProvider.shutdown();
    trace.disable();
    context.disable();
    rmSync(dir, { recursive: true, force: true });
  });

  beforeEach(() => {
    exporter.reset();
    reader = new TestMetricReader();
    meterProvider = new MeterProvider({ readers: [reader] });
    metrics.disable();
    metrics.setGlobalMeterProvider(meterProvider);

    savedEnv = Object.fromEntries(ENV_VARS.map((name) => [name, process.env[name]]));
    ENV_VARS.forEach((name) => delete process.env[name]);
    log = recordingLogger();
    clients = [];
    requests = [];
    failures = {};

    jest.mocked(ConfidentialClientApplication).mockReset().mockImplementation((config: Configuration) => {
      const kind: ClientKind = config.auth.clientSecret ? 'secret' : config.auth.clientCertificate ? 'certificate' : 'assertion';
      clients.push(kind);
      const acquireTokenByClientCredential = jest.fn(async ({ scopes }: { scopes: string[] }) => {
        requests.push({ kind, scope: scopes[0], tenant: config.auth.authority?.split('/').pop() });
        const failure = failures[kind];
        if (failure) {
          throw failure;
        }

        return authResult(TOKENS[kind]);
      });
      return { acquireTokenByClientCredential } as unknown as ConfidentialClientApplication;
    });

    jest.mocked(ManagedIdentityApplication).mockReset().mockImplementation(() => {
      const acquireToken = jest.fn(async () => authResult(TOKENS.managedIdentity));
      return { acquireToken } as unknown as ManagedIdentityApplication;
    });
  });

  afterEach(async () => {
    await meterProvider.shutdown();
    metrics.disable();
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  /** The points the metric reports in a new collection. */
  async function points(name: string): Promise<Point[]> {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics
      .filter((scopeMetrics) => scopeMetrics.scope.name === SCOPE_NAME)
      .flatMap((scopeMetrics) => scopeMetrics.metrics)
      .filter((metric) => metric.descriptor.name === name)
      .flatMap((metric) => (metric.dataPoints as Point[]).map(({ attributes, value }) => ({ attributes, value })));
  }

  /** The gauge's points, the main credential's first. */
  async function gaugePoints(): Promise<Point[]> {
    const use = (point: Point) => String(point.attributes['auth.credential.use']);
    return (await points(CREDENTIALS_GAUGE)).sort((a, b) => use(a).localeCompare(use(b)));
  }

  async function finishedSpans(): Promise<ReadableSpan[]> {
    await tracerProvider.forceFlush();
    return [...exporter.getFinishedSpans()];
  }

  /** Every attribute value on the finished spans, their events and the metric points, as text. */
  async function recordedValues(): Promise<string[]> {
    const { resourceMetrics } = await reader.collect();
    const metricAttributes = resourceMetrics.scopeMetrics
      .flatMap((scopeMetrics) => scopeMetrics.metrics)
      .flatMap((metric) => (metric.dataPoints as Point[]).map((point) => point.attributes));
    const spanAttributes = (await finishedSpans()).flatMap((span) => [
      span.attributes,
      ...span.events.map((event) => event.attributes ?? {}),
    ]);
    return [...metricAttributes, ...spanAttributes].flatMap((attributes) => Object.values(attributes).map(String));
  }

  /** A token manager from fresh modules, logging to this test's logger. What it logs when created is cleared. */
  async function createTokenManager(options: TokenManagerOptions) {
    const { TokenManager } = await isolated(() => import('../token-manager'));
    const tokenManager = new TokenManager({ clientId: CLIENT_ID, tenantId: CONFIGURED_TENANT, ...options }, log.logger);
    log.clear();
    return tokenManager;
  }

  /** Downloads a personal file with `open`, by default the helper loaded fresh. Returns what it threw, if anything. */
  async function download(
    target: Partial<FileFetchTarget>,
    options: OpenFileStreamOptions,
    open?: typeof openFileStream
  ): Promise<unknown> {
    const openStream = open ?? (await isolated(() => import('../files/download'))).openFileStream;
    try {
      const opened = await openStream(
        { scope: 'personal', downloadUrl: DOWNLOAD_URL, tenantId: ATTACHMENT_TENANT, ...target },
        options
      );
      await opened.stream.cancel();
      return undefined;
    } catch (err) {
      return err;
    }
  }

  /** A certificate's SharePoint credential for the conversation's tenant, unless `overrides` says otherwise. */
  const sharePointCredential = (
    token: SharePointCredential['token'],
    overrides: Partial<SharePointCredential> = {}
  ): SharePointCredential => ({ conversationTenantId: CONVERSATION_TENANT, kind: 'certificate', token, ...overrides });

  describe('the configured credentials gauge', () => {
    type GaugeCase = { name: string; options: () => TokenManagerOptions; main: string; sharePoint: string; source?: string };

    // Options are functions, so the certificate paths are read once beforeAll has written the files.
    const cases: GaugeCase[] = [
      { name: 'a client secret', options: () => ({ clientSecret: CLIENT_SECRET }), main: 'client_secret', sharePoint: 'none' },
      {
        name: 'a client secret and a PEM certificate',
        options: () => ({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.pem }),
        main: 'client_secret',
        sharePoint: 'certificate',
        source: 'pem',
      },
      {
        name: 'a client secret and a PFX certificate',
        options: () => ({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.pfx, clientCertificatePassword: PFX_PASSWORD }),
        main: 'client_secret',
        sharePoint: 'certificate',
        source: 'pfx',
      },
      {
        name: 'a client secret and a base64 certificate',
        options: () => ({ clientSecret: CLIENT_SECRET, clientCertificateBase64: pfxBase64, clientCertificatePassword: PFX_PASSWORD }),
        main: 'client_secret',
        sharePoint: 'certificate',
        source: 'base64',
      },
      {
        name: 'a client secret and a certificate file that is missing',
        options: () => ({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.missing }),
        main: 'client_secret',
        sharePoint: 'certificate',
      },
      {
        name: 'a client secret and a token function',
        options: () => ({ clientSecret: CLIENT_SECRET, token: tokenFunction }),
        main: 'client_secret',
        sharePoint: 'token_function',
      },
      {
        name: 'a client secret and a system-assigned FIC',
        options: () => ({ clientSecret: CLIENT_SECRET, managedIdentityClientId: 'system' }),
        main: 'client_secret',
        sharePoint: 'federated_identity',
      },
      {
        name: 'a client secret and a user-assigned FIC',
        options: () => ({ clientSecret: CLIENT_SECRET, managedIdentityClientId: 'managed-identity-client-id' }),
        main: 'client_secret',
        sharePoint: 'federated_identity',
      },
      {
        name: 'a client secret and the bot\'s own managed identity',
        options: () => ({ clientSecret: CLIENT_SECRET, managedIdentityClientId: CLIENT_ID }),
        main: 'client_secret',
        sharePoint: 'managed_identity',
      },
      {
        // The managed identity setting comes first for file downloads, so the certificate isn't used and has no source.
        name: 'a client secret, a certificate and a system-assigned FIC',
        options: () => ({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.pem, managedIdentityClientId: 'system' }),
        main: 'client_secret',
        sharePoint: 'federated_identity',
      },
      {
        name: 'a system-assigned FIC',
        options: () => ({ managedIdentityClientId: 'system' }),
        main: 'federated_identity',
        sharePoint: 'federated_identity',
      },
      { name: 'the bot\'s own managed identity', options: () => ({}), main: 'managed_identity', sharePoint: 'managed_identity' },
      { name: 'a token function', options: () => ({ token: tokenFunction }), main: 'token_function', sharePoint: 'token_function' },
      {
        // The token function stays the main credential, as in the release. File downloads use the federated identity credential.
        name: 'a token function and a system-assigned FIC',
        options: () => ({ token: tokenFunction, managedIdentityClientId: 'system' }),
        main: 'token_function',
        sharePoint: 'federated_identity',
      },
      {
        // As in the release, a bot with no secret uses its own managed identity for its other tokens.
        name: 'only a certificate',
        options: () => ({ clientCertificatePath: certificateFiles.pem }),
        main: 'managed_identity',
        sharePoint: 'certificate',
        source: 'pem',
      },
    ];

    /** Fails on any attribute, or any value, the gauge isn't meant to report. */
    const expectOnlyGaugeValues = (reported: Point[]) => {
      for (const { attributes } of reported) {
        for (const [key, value] of Object.entries(attributes)) {
          expect(Object.keys(GAUGE_VALUES)).toContain(key);
          expect(GAUGE_VALUES[key]).toContain(value);
        }
      }
    };

    it.each(cases)('reports $name, once recorded', async ({ options, main, sharePoint, source }) => {
      const tokenManager = await createTokenManager(options());
      expect(await gaugePoints()).toEqual([]);

      tokenManager.recordConfiguredCredentials();

      const reported = await gaugePoints();
      expect(reported).toEqual(credentialPoints(main, sharePoint, source));
      expectOnlyGaugeValues(reported);
    });

    it('reports the settings read from the environment', async () => {
      process.env.CLIENT_ID = CLIENT_ID;
      process.env.CLIENT_SECRET = CLIENT_SECRET;
      process.env.CLIENT_CERTIFICATE_BASE64 = pfxBase64;
      process.env.CLIENT_CERTIFICATE_PASSWORD = PFX_PASSWORD;
      const { TokenManager } = await isolated(() => import('../token-manager'));

      new TokenManager({}, log.logger).recordConfiguredCredentials();

      expect(await gaugePoints()).toEqual(credentialPoints('client_secret', 'certificate', 'base64'));
    });

    it('reports none for both when there is no client ID', async () => {
      const { TokenManager } = await isolated(() => import('../token-manager'));

      new TokenManager({}, log.logger).recordConfiguredCredentials();

      expect(await gaugePoints()).toEqual(credentialPoints('none', 'none'));
    });

    it('reports the same points on every collection', async () => {
      (await createTokenManager({ clientSecret: CLIENT_SECRET, managedIdentityClientId: 'system' })).recordConfiguredCredentials();

      expect(await gaugePoints()).toEqual(credentialPoints('client_secret', 'federated_identity'));
      expect(await gaugePoints()).toEqual(credentialPoints('client_secret', 'federated_identity'));
    });

    it('is recorded when the app initializes, not when it is created', async () => {
      const { App, TestAdapter } = await isolated(async () => ({
        App: (await import('../app')).App,
        TestAdapter: (await import('../test-utils')).TestAdapter,
      }));
      const app = new App({
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        tenantId: CONFIGURED_TENANT,
        clientCertificateBase64: pfxBase64,
        clientCertificatePassword: PFX_PASSWORD,
        httpServerAdapter: new TestAdapter(),
        logger: log.logger,
      });
      expect(await gaugePoints()).toEqual([]);

      await app.initialize();
      await app.initialize();

      expect(await gaugePoints()).toEqual(credentialPoints('client_secret', 'certificate', 'base64'));
    });
  });

  describe('getAppToken', () => {
    it.each([SHAREPOINT_SCOPE, SHAREPOINT_APP_ID_SCOPE])(
      'returns the client secret\'s token for %s, counts each one and warns once',
      async (scope) => {
        const tokenManager = await createTokenManager({ clientSecret: CLIENT_SECRET });

        expect((await tokenManager.getAppToken(scope))?.toString()).toBe(TOKENS.secret);
        expect((await tokenManager.getAppToken(scope))?.toString()).toBe(TOKENS.secret);

        expect(await points(APP_TOKEN_COUNTER)).toEqual([{ attributes: {}, value: 2 }]);
        expect(log.messages('warn')).toEqual([APP_TOKEN_CLIENT_SECRET_SHAREPOINT]);
        // Only the two requests getAppToken made. The log adds none.
        expect(requests).toEqual([
          { kind: 'secret', scope, tenant: CONFIGURED_TENANT },
          { kind: 'secret', scope, tenant: CONFIGURED_TENANT },
        ]);
      }
    );

    it('uses the client secret, not the certificate set for downloads', async () => {
      const tokenManager = await createTokenManager({
        clientSecret: CLIENT_SECRET,
        clientCertificateBase64: pfxBase64,
        clientCertificatePassword: PFX_PASSWORD,
      });

      expect((await tokenManager.getAppToken(SHAREPOINT_SCOPE, ATTACHMENT_TENANT))?.toString()).toBe(TOKENS.secret);

      expect(clients).toEqual(['secret']);
      expect(requests).toEqual([{ kind: 'secret', scope: SHAREPOINT_SCOPE, tenant: ATTACHMENT_TENANT }]);
      expect(await points(APP_TOKEN_COUNTER)).toEqual([{ attributes: {}, value: 1 }]);
      expect(log.messages('warn')).toEqual([APP_TOKEN_CLIENT_SECRET_SHAREPOINT]);
    });

    it('counts a token from the token function that was issued for a client secret', async () => {
      const issuedForSecret = fakeJwt({ azpacr: '1', issuedFor: 'a client secret, through the token function' });
      const tokenManager = await createTokenManager({ token: async (_scope: string | string[], _tenantId?: string) => issuedForSecret });

      expect((await tokenManager.getAppToken(SHAREPOINT_SCOPE))?.toString()).toBe(issuedForSecret);

      expect(await points(APP_TOKEN_COUNTER)).toEqual([{ attributes: {}, value: 1 }]);
      expect(log.messages('warn')).toEqual([APP_TOKEN_CLIENT_SECRET_SHAREPOINT]);
    });

    it('doesn\'t count or warn for other scopes, the bot token, or a token not issued for a client secret', async () => {
      const secretBot = await createTokenManager({ clientSecret: CLIENT_SECRET });
      const tokenFunctionBot = await createTokenManager({ token: tokenFunction });

      expect((await secretBot.getAppToken(GRAPH_SCOPE))?.toString()).toBe(TOKENS.secret);
      expect((await secretBot.getBotToken())?.toString()).toBe(TOKENS.secret);
      expect((await tokenFunctionBot.getAppToken(SHAREPOINT_SCOPE))?.toString()).toBe(TOKENS.tokenFunction);

      expect(await points(APP_TOKEN_COUNTER)).toEqual([]);
      expect(log.messages('warn')).toEqual([]);
    });
  });

  /** What the tests check on each finished span. */
  const summary = (span: ReadableSpan) => ({
    name: span.name,
    kind: span.kind,
    status: span.status.code,
    attributes: span.attributes,
    events: span.events.map((event) => event.name),
  });
  const outboundSpan = (attributes: Attributes, status = SpanStatusCode.UNSET, events: string[] = []) =>
    ({ name: OUTBOUND_SPAN, kind: SpanKind.CLIENT, status, attributes, events });
  const downloadSpan = (attributes: Attributes, status = SpanStatusCode.UNSET, events: string[] = []) =>
    ({ name: DOWNLOAD_SPAN, kind: SpanKind.INTERNAL, status, attributes, events });

  describe('a file download', () => {
    it('sends the SharePoint token and records the token request inside the download', async () => {
      const token = tokenReturning(TOKENS.certificate);
      const { fetch, calls } = fakeFetch();

      expect(await download({}, { fetch, sharePointCredential: sharePointCredential(token) })).toBeUndefined();

      expect(token).toHaveBeenCalledWith(SHAREPOINT_SCOPE, ATTACHMENT_TENANT);
      expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: `Bearer ${TOKENS.certificate}` }]);
      const spans = await finishedSpans();
      expect(spans.map(summary)).toEqual([
        outboundSpan(outboundAttributes()),
        downloadSpan(requestAttributes()),
      ]);
      expect(spans[0].parentSpanContext?.spanId).toBe(spans[1].spanContext().spanId);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes: requestAttributes(), value: 1 }]);
    });

    it('uses the conversation\'s tenant when the attachment has none', async () => {
      const token = tokenReturning(TOKENS.certificate);
      const { fetch } = fakeFetch();

      await download({ tenantId: undefined }, { fetch, sharePointCredential: sharePointCredential(token) });

      expect(token).toHaveBeenCalledWith(SHAREPOINT_SCOPE, CONVERSATION_TENANT);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ tenant: 'conversation' })),
        downloadSpan(requestAttributes()),
      ]);
    });

    it('sends a pre-authorized URL without a token when the agentic recipient has no agentic app ID', async () => {
      const { fetch, calls } = fakeFetch();

      expect(await download({ downloadUrl: PRE_AUTHORIZED_URL }, { fetch, agenticTurn: true })).toBeUndefined();

      const attributes = requestAttributes({ reason: 'unexpected_activity', kind: 'none', preAuthorized: true });
      expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
      expect((await finishedSpans()).map(summary)).toEqual([downloadSpan(attributes)]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it('sends a pre-authorized URL without a token, and requests none, when the SharePoint credential is none', async () => {
      const token = tokenReturning(TOKENS.certificate);
      const { fetch, calls } = fakeFetch();

      await download({ downloadUrl: PRE_AUTHORIZED_URL }, { fetch, sharePointCredential: sharePointCredential(token, { kind: 'none' }) });

      expect(token).not.toHaveBeenCalled();
      expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        downloadSpan(requestAttributes({ reason: 'no_credential', kind: 'none', preAuthorized: true })),
      ]);
    });

    it.each([undefined, ''])('records a token request that returned %p as getting none', async (value) => {
      const { fetch, calls } = fakeFetch();

      await download({ downloadUrl: PRE_AUTHORIZED_URL }, { fetch, sharePointCredential: sharePointCredential(tokenReturning(value)) });

      const attributes = requestAttributes({ reason: 'credential_failed', preAuthorized: true });
      expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ result: 'none' })),
        downloadSpan(attributes),
      ]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it.each([
      ['in its message', new Error('AADSTS700016: Application with identifier was not found in the directory.'), 'AADSTS700016'],
      [
        'only in its cause',
        new Error('couldn\'t get a token', { cause: new Error('AADSTS7000229: The client application is missing service principal.') }),
        'AADSTS7000229',
      ],
    ])('records Entra\'s error code %s when the token request fails', async (_where, error, code) => {
      const { fetch, calls } = fakeFetch();

      expect(
        await download({ downloadUrl: PRE_AUTHORIZED_URL }, { fetch, sharePointCredential: sharePointCredential(tokenThrowing(error)) })
      ).toBeUndefined();

      const attributes = requestAttributes({ reason: 'credential_failed', preAuthorized: true });
      expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ result: 'failed', errorCode: code }), SpanStatusCode.ERROR, ['exception']),
        downloadSpan(attributes),
      ]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it('records a failed token request without a code when the error has none', async () => {
      const { fetch } = fakeFetch();

      await download(
        { downloadUrl: PRE_AUTHORIZED_URL },
        { fetch, sharePointCredential: sharePointCredential(tokenThrowing(new Error('network unreachable'))) }
      );

      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ result: 'failed' }), SpanStatusCode.ERROR, ['exception']),
        downloadSpan(requestAttributes({ reason: 'credential_failed', preAuthorized: true })),
      ]);
    });

    it('sends a pre-authorized URL without a token when neither the attachment nor the conversation has a tenant', async () => {
      const token = tokenReturning(TOKENS.certificate);
      const { fetch } = fakeFetch();

      await download(
        { downloadUrl: PRE_AUTHORIZED_URL, tenantId: undefined },
        { fetch, sharePointCredential: sharePointCredential(token, { conversationTenantId: undefined }) }
      );

      expect(token).not.toHaveBeenCalled();
      expect((await finishedSpans()).map(summary)).toEqual([
        downloadSpan(requestAttributes({ reason: 'unexpected_activity', preAuthorized: true })),
      ]);
    });

    describe('with no token, for a download URL that isn\'t pre-authorized', () => {
      // Only pre-authorized URLs work without a token, so the download stops before calling SharePoint, and is recorded as a failure.
      const failure = new Error('AADSTS700016: Application with identifier was not found in the directory.');
      const cases: Array<{
        name: string;
        target?: Partial<FileFetchTarget>;
        credential?: () => SharePointCredential;
        agenticTurn?: boolean;
        reason: string;
        kind: string;
        outbound: Array<ReturnType<typeof outboundSpan>>;
      }> = [
        { name: 'the agentic recipient has no agentic app ID', agenticTurn: true, reason: 'unexpected_activity', kind: 'none', outbound: [] },
        { name: 'there\'s no credential on a bot turn', reason: 'no_credential', kind: 'none', outbound: [] },
        {
          name: 'the SharePoint credential is none',
          credential: () => sharePointCredential(tokenReturning(TOKENS.certificate), { kind: 'none' }),
          reason: 'no_credential',
          kind: 'none',
          outbound: [],
        },
        {
          name: 'neither the attachment nor the conversation has a tenant',
          target: { tenantId: undefined },
          credential: () => sharePointCredential(tokenReturning(TOKENS.certificate), { conversationTenantId: undefined }),
          reason: 'unexpected_activity',
          kind: 'certificate',
          outbound: [],
        },
        {
          name: 'the token request returned none',
          credential: () => sharePointCredential(tokenReturning(undefined)),
          reason: 'credential_failed',
          kind: 'certificate',
          outbound: [outboundSpan(outboundAttributes({ result: 'none' }))],
        },
        {
          name: 'the token request failed',
          credential: () => sharePointCredential(tokenThrowing(failure)),
          reason: 'credential_failed',
          kind: 'certificate',
          outbound: [
            outboundSpan(outboundAttributes({ result: 'failed', errorCode: 'AADSTS700016' }), SpanStatusCode.ERROR, ['exception']),
          ],
        },
      ];

      it.each(cases)('stops when $name, and records it', async ({ target, credential, agenticTurn, reason, kind, outbound }) => {
        const { fetch, calls } = fakeFetch();

        const error = await download(target ?? {}, { fetch, sharePointCredential: credential?.(), agenticTurn });

        const attributes = requestAttributes({ reason, kind, stopped: true });
        expect((error as Error).name).toBe('FileSharePointTokenError');
        expect(calls).toEqual([]);
        const spans = await finishedSpans();
        expect(spans.map(summary)).toEqual([...outbound, downloadSpan(attributes, SpanStatusCode.ERROR, ['exception'])]);
        expect(spans[spans.length - 1].status.message).toBe((error as Error).message);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
      });
    });

    it('requests no SharePoint token on an agentic user\'s turn, and records the Graph read with its route', async () => {
      const token = tokenReturning(TOKENS.certificate);
      const { fetch, calls } = fakeFetch();

      expect(
        await download(
          { contentUrl: CONTENT_URL },
          {
            fetch,
            credential: { actor: 'agenticUser', token: async () => 'agent-token' },
            sharePointCredential: sharePointCredential(token),
            log: log.logger,
          }
        )
      ).toBeUndefined();

      expect(token).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toContain('/shares/');
      const [span] = await finishedSpans();
      expect(span.name).toBe(DOWNLOAD_SPAN);
      expect(span.attributes).toEqual({ 'files.download.route': 'content_url', 'http.response.status_code': 200 });
      expect(await points(DOWNLOAD_COUNTER)).toEqual([
        { attributes: { 'files.download.route': 'content_url', 'http.response.status_code': 200 }, value: 1 },
      ]);
      expect(log.messages('warn')).toEqual([]);
    });

    describe('an agentic user\'s sharing link read', () => {
      const LINK = 'https://contoso-my.sharepoint.com/:b:/g/personal/a/EaBcDeF?e=xYz12';
      const agentic = { actor: 'agenticUser' as const, token: async () => 'agent-token' };

      /** A fetch that answers the link read with `link`, and the contentUrl read with `contentUrl`. */
      function routedFetch(link: { status: number; body?: string }, contentUrl: { status: number; body?: string }) {
        const linkPath = `/shares/u!${Buffer.from(LINK, 'utf8').toString('base64url')}/`;
        return async (url: string) => {
          const { status, body } = url.includes(linkPath) ? link : contentUrl;
          return new Response(status === 200 ? 'file bytes' : (body ?? null), { status, headers: status === 200 ? {} : JSON_TYPE });
        };
      }

      /** A fetch that starts and ends a span for each request, as HTTP instrumentation does. */
      function tracingFetch(link = 200) {
        const inner = routedFetch({ status: link, body: link === 200 ? undefined : jsonError('itemNotFound') }, { status: 200 });
        return async (url: string) => {
          trace.getTracer('http-instrumentation').startSpan('GET').end();
          return inner(url);
        };
      }

      it.each([
        ['a link read', { downloadUrl: LINK }, 200, 'link'],
        ['a contentUrl read', { downloadUrl: undefined }, 200, 'content_url'],
        ['a card whose downloadUrl has tempauth', { downloadUrl: PRE_AUTHORIZED_URL }, 200, 'content_url'],
        ['a fallback', { downloadUrl: LINK }, 404, 'fallback'],
      ])('records no span for the Graph requests of %s, and keeps the download span', async (_, card, link, route) => {
        await download({ ...card, tenantId: undefined, contentUrl: CONTENT_URL }, { fetch: tracingFetch(link), credential: agentic, log: log.logger });

        const spans = await finishedSpans();
        expect(spans.map((span) => span.name)).toEqual([DOWNLOAD_SPAN]);
        expect(spans[0].attributes['files.download.route']).toBe(route);
      });

      it('records no span for the redirect hop the Graph read follows', async () => {
        const hop = createNetServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => hop.listen(0, '127.0.0.1', resolve));
        const graph = createHttpServer((_req, res) => {
          res.writeHead(302, { location: `https://127.0.0.1:${(hop.address() as AddressInfo).port}/sites/a/download.aspx?tempauth=HOPSECRET` });
          res.end();
        });
        await new Promise<void>((resolve) => graph.listen(0, '127.0.0.1', resolve));
        const requested: string[] = [];
        const spies = [http, https].map((module) => {
          const request = module.request;
          return jest.spyOn(module, 'request').mockImplementation(((...args: Parameters<typeof request>) => {
            requested.push(module === http ? 'http' : 'https');
            trace.getTracer('http-instrumentation').startSpan('GET').end();
            return request.apply(module, args);
          }) as typeof request);
        });

        try {
          await download(
            { downloadUrl: undefined, tenantId: undefined, contentUrl: CONTENT_URL },
            { httpClient: new HttpClient(), credential: { ...agentic, baseUrlRoot: `http://127.0.0.1:${(graph.address() as AddressInfo).port}` } }
          );

          expect(requested).toEqual(['http', 'https']);
          expect((await finishedSpans()).map((span) => span.name)).toEqual([DOWNLOAD_SPAN]);
        } finally {
          spies.forEach((spy) => spy.mockRestore());
          graph.close();
          hop.close();
        }
      });

      it('records no span for the Graph request through the HTTP client', async () => {
        const httpClient = {
          get: async () => {
            trace.getTracer('http-instrumentation').startSpan('GET').end();
            return { status: 200, statusText: 'OK', data: Readable.from([Buffer.from('file bytes')]), headers: {} };
          },
        } as unknown as HttpClient;

        await download({ downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL }, { httpClient, credential: agentic });

        expect((await finishedSpans()).map((span) => span.name)).toEqual([DOWNLOAD_SPAN]);
      });

      it('records a span for a bot\'s request', async () => {
        await download({ downloadUrl: PRE_AUTHORIZED_URL }, { fetch: tracingFetch(), sharePointCredential: sharePointCredential(tokenReturning(TOKENS.certificate), { kind: 'none' }) });

        expect((await finishedSpans()).map((span) => span.name).sort()).toEqual(['GET', DOWNLOAD_SPAN].sort());
      });

      it('records the link route on a link read', async () => {
        await download({ downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL }, { fetch: routedFetch({ status: 200 }, { status: 200 }), credential: agentic });

        expect((await finishedSpans())[0].attributes).toEqual({ 'files.download.route': 'link', 'http.response.status_code': 200 });
        expect(await points(DOWNLOAD_COUNTER)).toEqual([
          { attributes: { 'files.download.route': 'link', 'http.response.status_code': 200 }, value: 1 },
        ]);
      });

      it('records both requests and the link\'s status when it falls back', async () => {
        await download(
          { downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL },
          { fetch: routedFetch({ status: 403, body: jsonError('accessDenied') }, { status: 200 }), credential: agentic, log: log.logger }
        );

        expect((await finishedSpans())[0].attributes).toEqual({
          'files.download.route': 'fallback',
          'files.download.link_status': 403,
          'http.response.status_code': 200,
        });
        expect(await points(DOWNLOAD_COUNTER)).toEqual([
          { attributes: { 'files.download.route': 'link', 'http.response.status_code': 403, 'files.download.error_reason': 'refused' }, value: 1 },
          { attributes: { 'files.download.route': 'fallback', 'http.response.status_code': 200 }, value: 1 },
        ]);
      });

      it('records the contentUrl read\'s outcome on the span, and both requests, when the fallback also fails', async () => {
        await download(
          { downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL },
          { fetch: routedFetch({ status: 404, body: jsonError('itemNotFound') }, { status: 403, body: jsonError('accessDenied') }), credential: agentic }
        );

        expect((await finishedSpans())[0].attributes).toEqual({
          'files.download.route': 'fallback',
          'files.download.link_status': 404,
          'http.response.status_code': 403,
          'files.download.error_reason': 'refused',
          'files.download.error_code': 'accessDenied',
        });
        expect(await points(DOWNLOAD_COUNTER)).toEqual([
          { attributes: { 'files.download.route': 'link', 'http.response.status_code': 404, 'files.download.error_reason': 'not_found' }, value: 1 },
          { attributes: { 'files.download.route': 'fallback', 'http.response.status_code': 403, 'files.download.error_reason': 'refused' }, value: 1 },
        ]);
      });

      it('records the error code on the span only', async () => {
        await download({ downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL }, { fetch: routedFetch({ status: 401, body: jsonError('unauthenticated') }, { status: 200 }), credential: agentic });

        expect((await finishedSpans())[0].attributes).toEqual({
          'files.download.route': 'link',
          'http.response.status_code': 401,
          'files.download.error_reason': 'refused',
          'files.download.error_code': 'unauthenticated',
        });
        expect(await points(DOWNLOAD_COUNTER)).toEqual([
          { attributes: { 'files.download.route': 'link', 'http.response.status_code': 401, 'files.download.error_reason': 'refused' }, value: 1 },
        ]);
      });

      it.each([
        ['a 64-character code', 'a'.repeat(64), true],
        ['a 65-character code', 'a'.repeat(65), false],
      ])('records %s on the span only when it is kept', async (_, code, kept) => {
        await download({ downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL }, { fetch: routedFetch({ status: 401, body: jsonError(code) }, { status: 200 }), credential: agentic });

        expect((await finishedSpans())[0].attributes['files.download.error_code']).toBe(kept ? code : undefined);
      });

      it('records a failed read with no message, exception or service text on the span', async () => {
        await download(
          { downloadUrl: LINK, tenantId: undefined, contentUrl: CONTENT_URL },
          {
            fetch: routedFetch({ status: 404, body: jsonError('itemNotFound') }, { status: 403, body: jsonError('accessDenied') }),
            credential: agentic,
            log: log.logger,
          }
        );

        const [span] = await finishedSpans();
        expect(span.status).toEqual({ code: SpanStatusCode.ERROR });
        expect(span.events).toEqual([]);
        const recorded = (await recordedValues()).join(' ');
        expect(recorded).not.toContain(SERVICE_MESSAGE);
        expect(recorded).not.toContain('u!');
        expect(recorded).not.toContain(LINK);
        expect(recorded).not.toContain('agent-token');
      });

      it.each([
        [404, 'itemNotFound', 'not_found'],
        [429, 'activityLimitReached', 'throttled'],
        [500, 'generalException', 'failed'],
        [409, 'conflict', 'failed'],
      ])('records a contentUrl read that fails with %i, its reason and its code', async (status, code, reason) => {
        await download({ contentUrl: CONTENT_URL }, { fetch: answeringFetch(status, { headers: JSON_TYPE, body: jsonError(code) }).fetch, credential: agentic });

        expect((await finishedSpans())[0].attributes).toEqual({
          'files.download.route': 'content_url',
          'http.response.status_code': status,
          'files.download.error_reason': reason,
          'files.download.error_code': code,
        });
        expect(await points(DOWNLOAD_COUNTER)).toEqual([
          { attributes: { 'files.download.route': 'content_url', 'http.response.status_code': status, 'files.download.error_reason': reason }, value: 1 },
        ]);
      });

      it.each([
        ['network', undefined],
        ['cancelled', 'abort'],
      ])('records a read that gets no response as %s', async (reason, abort) => {
        const controller = new AbortController();
        const fetch = async () => {
          if (abort) {
            controller.abort();
          }
          throw new TypeError('fetch failed');
        };

        await download({ contentUrl: CONTENT_URL }, { fetch, credential: agentic, signal: controller.signal });

        expect(await points(DOWNLOAD_COUNTER)).toEqual([
          { attributes: { 'files.download.route': 'content_url', 'files.download.error_reason': reason }, value: 1 },
        ]);
      });

      it('counts no request when the token could not be acquired', async () => {
        const { fetch, calls } = fakeFetch();

        await download({ contentUrl: CONTENT_URL }, {
          fetch,
          credential: { actor: 'agenticUser', token: async () => { throw new Error('tenantId is required'); } },
        });

        expect(calls).toEqual([]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([]);
        expect((await finishedSpans())[0].attributes).toEqual({ 'files.download.route': 'content_url' });
      });

      it('sends nothing and counts nothing when the caller gives up while the token is acquired', async () => {
        const { fetch, calls } = fakeFetch();
        const controller = new AbortController();
        const token = async () => {
          controller.abort();
          return 'agent-token';
        };

        const error = await download({ contentUrl: CONTENT_URL }, { fetch, credential: { actor: 'agenticUser', token }, signal: controller.signal });

        expect((error as Error).name).toBe('CanceledError');
        expect(calls).toEqual([]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([]);
      });

      it('surfaces a cancel at once while the token is still pending, sending and counting nothing', async () => {
        const { fetch, calls } = fakeFetch();
        const controller = new AbortController();
        const token = () => new Promise<string>(() => controller.abort());

        const error = await download({ contentUrl: CONTENT_URL }, { fetch, credential: { actor: 'agenticUser', token }, signal: controller.signal });

        expect((error as Error).name).toBe('CanceledError');
        expect(calls).toEqual([]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([]);
      });

      it('sends nothing and counts nothing when the caller already gave up', async () => {
        const { fetch, calls } = fakeFetch();
        const token = jest.fn(async () => 'agent-token');
        const controller = new AbortController();
        controller.abort();

        const error = await download({ contentUrl: CONTENT_URL }, { fetch, credential: { actor: 'agenticUser', token }, signal: controller.signal });

        expect((error as Error).name).toBe('CanceledError');
        expect(token).not.toHaveBeenCalled();
        expect(calls).toEqual([]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([]);
      });
    });

    it.each([
      ['in lower case', PRE_AUTHORIZED_URL],
      ['in mixed case', `${DOWNLOAD_URL}&TempAuth=${PRE_AUTHORIZED_VALUE}`],
    ])('records a URL with its pre-authorizing parameter %s as pre-authorized, and keeps it out of the scope', async (_case, url) => {
      const token = tokenReturning(TOKENS.certificate);
      const { fetch, calls } = fakeFetch();

      await download({ downloadUrl: url }, { fetch, sharePointCredential: sharePointCredential(token) });

      const attributes = requestAttributes({ preAuthorized: true });
      expect(token).toHaveBeenCalledWith(SHAREPOINT_SCOPE, ATTACHMENT_TENANT);
      expect(calls).toEqual([{ url, authorization: `Bearer ${TOKENS.certificate}` }]);
      expect((await finishedSpans()).map(summary)).toEqual([outboundSpan(outboundAttributes()), downloadSpan(attributes)]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it.each([
      // The URL carries no expiry, so it isn't known to have expired, and the request was refused.
      [401, 'FileAccessError', { 'files.download.url.expired': 'unknown', 'files.download.error_reason': 'refused' }],
      [403, 'FileAccessError', { 'files.download.url.expired': 'unknown', 'files.download.error_reason': 'refused' }],
      [500, 'FileDownloadError', { 'files.download.error_reason': 'failed' }],
    ])('records a %i response on the span and the counter', async (status, errorName, why) => {
      const { fetch } = fakeFetch(status);

      const error = await download({}, { fetch, sharePointCredential: sharePointCredential(tokenReturning(TOKENS.certificate)) });

      const attributes = { ...requestAttributes({ status }), ...why };
      expect((error as Error).name).toBe(errorName);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes()),
        downloadSpan(attributes, SpanStatusCode.ERROR, ['exception']),
      ]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it('records a request that threw, with no status, as a network failure', async () => {
      const { fetch } = fakeFetch(new Error('socket hang up'));

      const error = await download({}, { fetch, sharePointCredential: sharePointCredential(tokenReturning(TOKENS.certificate)) });

      const attributes = { ...requestAttributes({ status: null }), 'files.download.error_reason': 'network' };
      expect((error as Error).message).toBe('socket hang up');
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes()),
        downloadSpan(attributes, SpanStatusCode.ERROR, ['exception']),
      ]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it('records a request the caller cancelled as cancelled, with the span\'s status an error', async () => {
      const controller = new AbortController();
      const fetch = async () => {
        controller.abort();
        throw controller.signal.reason;
      };

      const error = await download(
        {},
        { fetch, signal: controller.signal, sharePointCredential: sharePointCredential(tokenReturning(TOKENS.certificate)) }
      );

      const attributes = { ...requestAttributes({ status: null }), 'files.download.error_reason': 'cancelled' };
      expect(error).toMatchObject({ name: 'AbortError' });
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes()),
        downloadSpan(attributes, SpanStatusCode.ERROR, ['exception']),
      ]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    describe('a response that isn\'t a success, for a URL with an expiry', () => {
      const credential = () => sharePointCredential(tokenReturning(TOKENS.certificate));

      it.each([
        // An HTML 401 body carries no code.
        ['refused, for a URL that expires an hour from now', HOUR, 'FileAccessError', 'false', 'refused'],
        ['refused, for a URL that expires 4 minutes from now', 4 * MINUTE, 'FileAccessError', 'false', 'refused'],
        ['expired, for a URL that expired an hour ago', -HOUR, 'FileUrlExpiredError', 'true', 'expired'],
      ])('records a 401 as %s', async (_name, ms, errorName, expired, reason) => {
        const { fetch } = answeringFetch(401, { headers: HTML_TYPE, body: '<html>401 UNAUTHORIZED</html>' });

        const error = await download({ downloadUrl: urlWithExpiry(expiryIn(ms)) }, { fetch, sharePointCredential: credential() });

        const attributes = {
          ...requestAttributes({ status: 401, preAuthorized: true }),
          'files.download.url.expired': expired,
          'files.download.error_reason': reason,
        };
        expect((error as Error).name).toBe(errorName);
        expect((await finishedSpans()).map(summary)).toEqual([
          outboundSpan(outboundAttributes()),
          downloadSpan(attributes, SpanStatusCode.ERROR, ['exception']),
        ]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
      });

      it('records SharePoint\'s error code on the span, not the counter', async () => {
        const { fetch } = answeringFetch(401, { headers: JSON_TYPE, body: jsonError('unauthenticated') });

        const error = await download({ downloadUrl: urlWithExpiry(expiryIn(HOUR)) }, { fetch, sharePointCredential: credential() });

        const counted = {
          ...requestAttributes({ status: 401, preAuthorized: true }),
          'files.download.url.expired': 'false',
          'files.download.error_reason': 'refused',
        };
        expect(error).toMatchObject({ name: 'FileAccessError', status: 401, actor: 'app', errorCode: 'unauthenticated' });
        expect((await finishedSpans()).map(summary)).toEqual([
          outboundSpan(outboundAttributes()),
          downloadSpan({ ...counted, 'files.download.error_code': 'unauthenticated' }, SpanStatusCode.ERROR, ['exception']),
        ]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes: counted, value: 1 }]);
      });

      it.each<[number, Record<string, string>, string]>([
        [404, {}, 'not_found'],
        [429, { 'retry-after': '30' }, 'throttled'],
        [503, { 'retry-after': '30' }, 'throttled'],
        [503, {}, 'failed'],
      ])('records a %i with headers %p as %s, and doesn\'t read the URL\'s expiry', async (status, headers, reason) => {
        const { fetch } = answeringFetch(status, { headers });

        const error = await download({ downloadUrl: urlWithExpiry(expiryIn(HOUR)) }, { fetch, sharePointCredential: credential() });

        const attributes = { ...requestAttributes({ status, preAuthorized: true }), 'files.download.error_reason': reason };
        expect((error as Error).name).toBe('FileDownloadError');
        expect((await finishedSpans()).map(summary)).toEqual([
          outboundSpan(outboundAttributes()),
          downloadSpan(attributes, SpanStatusCode.ERROR, ['exception']),
        ]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
      });
    });
  });

  describe('a file download with the bot\'s settings', () => {
    /**
     * A token manager with these settings, and a download that gets its SharePoint
     * credential the way the app does for a turn in the conversation's tenant.
     */
    async function bot(options: TokenManagerOptions) {
      const { open, selectSharePointCredential, TokenManager } = await isolated(async () => ({
        open: (await import('../files/download')).openFileStream,
        selectSharePointCredential: (await import('../files-credential')).selectSharePointCredential,
        TokenManager: (await import('../token-manager')).TokenManager,
      }));
      const tokenManager = new TokenManager({ clientId: CLIENT_ID, tenantId: CONFIGURED_TENANT, ...options }, log.logger);
      log.clear();
      const sharePointCredential = selectSharePointCredential({
        channelId: 'msteams',
        tenantId: CONVERSATION_TENANT,
        credentialKind: tokenManager.sharePointCredentialKind,
        getSharePointToken: (scope, tenantId) => tokenManager.getSharePointToken(scope, tenantId),
        getAgenticSharePointToken: (scope, agenticAppId, tenantId) => tokenManager.getAgenticAppToken(scope, agenticAppId, tenantId),
      });
      return {
        tokenManager,
        download: (fetch: FileFetch, target: Partial<FileFetchTarget> = {}) =>
          download(target, { fetch, sharePointCredential, log: log.logger }, open),
      };
    }

    it('sends the certificate\'s token when the bot has a client secret and a certificate', async () => {
      const secretAndCertificate = await bot({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.pem });
      const { fetch, calls } = fakeFetch();

      expect(await secretAndCertificate.download(fetch)).toBeUndefined();

      expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: `Bearer ${TOKENS.certificate}` }]);
      expect(requests).toEqual([{ kind: 'certificate', scope: SHAREPOINT_SCOPE, tenant: ATTACHMENT_TENANT }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes()),
        downloadSpan(requestAttributes()),
      ]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes: requestAttributes(), value: 1 }]);
    });

    it('sends the token function\'s token when the bot has a client secret and a token function', async () => {
      const secretAndTokenFunction = await bot({ clientSecret: CLIENT_SECRET, token: tokenFunction });
      const { fetch, calls } = fakeFetch();

      expect(await secretAndTokenFunction.download(fetch)).toBeUndefined();

      expect(tokenFunction).toHaveBeenCalledWith(SHAREPOINT_SCOPE, ATTACHMENT_TENANT);
      expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: `Bearer ${TOKENS.tokenFunction}` }]);
      expect(requests).toEqual([]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ kind: 'token_function' })),
        downloadSpan(requestAttributes({ kind: 'token_function' })),
      ]);
    });

    it.each([
      ['a federated identity credential', {}],
      ['a client secret and a federated identity credential', { clientSecret: CLIENT_SECRET }],
    ])('sends the federated identity credential\'s token when the bot has %s', async (_name, options) => {
      const withFederatedIdentity = await bot({ ...options, managedIdentityClientId: 'system' });
      const { fetch, calls } = fakeFetch();

      expect(await withFederatedIdentity.download(fetch)).toBeUndefined();

      expect(calls).toEqual([{ url: DOWNLOAD_URL, authorization: `Bearer ${TOKENS.assertion}` }]);
      expect(requests).toEqual([{ kind: 'assertion', scope: SHAREPOINT_SCOPE, tenant: ATTACHMENT_TENANT }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ kind: 'federated_identity' })),
        downloadSpan(requestAttributes({ kind: 'federated_identity' })),
      ]);
    });

    it('sends the federated identity credential\'s token, and never calls the token function, when the bot has both', async () => {
      const token = jest.fn(async (_scope: string | string[], _tenantId?: string) => TOKENS.tokenFunction);
      const withBoth = await bot({ token, managedIdentityClientId: 'system' });
      const { fetch, calls } = fakeFetch();

      expect(await withBoth.download(fetch)).toBeUndefined();

      expect(token).not.toHaveBeenCalled();
      expect(calls).toHaveLength(1);
      expect(calls[0].authorization).toContain(TOKENS.assertion);
      expect(requests).toEqual([{ kind: 'assertion', scope: SHAREPOINT_SCOPE, tenant: ATTACHMENT_TENANT }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ kind: 'federated_identity' })),
        downloadSpan(requestAttributes({ kind: 'federated_identity' })),
      ]);
    });

    it('sends the federated identity credential\'s token, not the certificate\'s, when the bot has both', async () => {
      const withBoth = await bot({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.pem, managedIdentityClientId: 'system' });
      const { fetch, calls } = fakeFetch();

      expect(await withBoth.download(fetch)).toBeUndefined();

      expect(calls).toHaveLength(1);
      expect(calls[0].authorization).toContain(TOKENS.assertion);
      expect(requests).toEqual([{ kind: 'assertion', scope: SHAREPOINT_SCOPE, tenant: ATTACHMENT_TENANT }]);
      expect((await finishedSpans()).map(summary)).toEqual([
        outboundSpan(outboundAttributes({ kind: 'federated_identity' })),
        downloadSpan(requestAttributes({ kind: 'federated_identity' })),
      ]);
    });

    it('sends a pre-authorized URL without a token, and requests none, when the bot has only a client secret', async () => {
      const secretOnly = await bot({ clientSecret: CLIENT_SECRET });
      const { fetch, calls } = fakeFetch();

      expect(await secretOnly.download(fetch, { downloadUrl: PRE_AUTHORIZED_URL })).toBeUndefined();

      const attributes = requestAttributes({ reason: 'no_credential', kind: 'none', preAuthorized: true });
      expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
      expect(requests).toEqual([]);
      expect((await finishedSpans()).map(summary)).toEqual([downloadSpan(attributes)]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    it('stops a download URL that isn\'t pre-authorized, and requests no token, when the bot has only a client secret', async () => {
      const secretOnly = await bot({ clientSecret: CLIENT_SECRET });
      const { fetch, calls } = fakeFetch();

      const error = await secretOnly.download(fetch);

      const attributes = requestAttributes({ reason: 'no_credential', kind: 'none', stopped: true });
      expect(error).toMatchObject({ name: 'FileSharePointTokenError', reason: 'noCredential' });
      expect(calls).toEqual([]);
      expect(requests).toEqual([]);
      expect((await finishedSpans()).map(summary)).toEqual([downloadSpan(attributes, SpanStatusCode.ERROR, ['exception'])]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
    });

    describe('when the token function returns a token issued for a client secret', () => {
      // SharePoint doesn't support tokens issued for a client secret for file downloads, so it's treated as no token and never sent.
      const secretTokenFunction = () => jest.fn(async (_scope: string | string[], _tenantId?: string) => TOKENS.secret);
      const outbound = () => outboundSpan(outboundAttributes({ kind: 'token_function', result: 'none' }));

      it('sends a pre-authorized URL without it, and records client_secret_token', async () => {
        const token = secretTokenFunction();
        const withSecretToken = await bot({ clientSecret: CLIENT_SECRET, token });
        const { fetch, calls } = fakeFetch();

        expect(await withSecretToken.download(fetch, { downloadUrl: PRE_AUTHORIZED_URL })).toBeUndefined();

        const attributes = requestAttributes({ reason: 'client_secret_token', kind: 'token_function', preAuthorized: true });
        expect(token).toHaveBeenCalledWith(SHAREPOINT_SCOPE, ATTACHMENT_TENANT);
        expect(calls).toEqual([{ url: PRE_AUTHORIZED_URL, authorization: undefined }]);
        expect((await finishedSpans()).map(summary)).toEqual([outbound(), downloadSpan(attributes)]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 1 }]);
      });

      it('stops a download URL that isn\'t pre-authorized, records client_secret_token, and warns once', async () => {
        const withSecretToken = await bot({ clientSecret: CLIENT_SECRET, token: secretTokenFunction() });
        const { fetch, calls } = fakeFetch();

        const errors = [await withSecretToken.download(fetch), await withSecretToken.download(fetch)];

        const attributes = requestAttributes({ reason: 'client_secret_token', kind: 'token_function', stopped: true });
        const stopped = [outbound(), downloadSpan(attributes, SpanStatusCode.ERROR, ['exception'])];
        expect(errors).toEqual([
          expect.objectContaining({ name: 'FileSharePointTokenError', reason: 'clientSecretToken' }),
          expect.objectContaining({ name: 'FileSharePointTokenError', reason: 'clientSecretToken' }),
        ]);
        expect(calls).toEqual([]);
        expect(requests).toEqual([]);
        expect((await finishedSpans()).map(summary)).toEqual([...stopped, ...stopped]);
        expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 2 }]);
        expect(log.messages('warn')).toEqual([
          expect.stringMatching(/^The token function returned a SharePoint token issued for a client secret, so it isn't sent\. SharePoint doesn't support tokens issued for a client secret for file downloads\./),
        ]);
      });
    });

    it('records each failed certificate token request with Entra\'s code, and warns once', async () => {
      failures.certificate = new Error(
        'AADSTS700027: The certificate with identifier used to sign the client assertion is not registered on application.'
      );
      const secretAndCertificate = await bot({ clientSecret: CLIENT_SECRET, clientCertificatePath: certificateFiles.pem });
      const { fetch, calls } = fakeFetch();

      expect(await secretAndCertificate.download(fetch, { downloadUrl: PRE_AUTHORIZED_URL })).toBeUndefined();
      expect(await secretAndCertificate.download(fetch, { downloadUrl: PRE_AUTHORIZED_URL })).toBeUndefined();

      const attributes = requestAttributes({ reason: 'credential_failed', preAuthorized: true });
      const failedSpans = [
        outboundSpan(outboundAttributes({ result: 'failed', errorCode: 'AADSTS700027' }), SpanStatusCode.ERROR, ['exception']),
        downloadSpan(attributes),
      ];
      expect(calls).toEqual([
        { url: PRE_AUTHORIZED_URL, authorization: undefined },
        { url: PRE_AUTHORIZED_URL, authorization: undefined },
      ]);
      expect((await finishedSpans()).map(summary)).toEqual([...failedSpans, ...failedSpans]);
      expect(await points(DOWNLOAD_COUNTER)).toEqual([{ attributes, value: 2 }]);
      expect(log.messages('warn')).toEqual([
        expect.stringMatching(
          /^A file download couldn't get a SharePoint token with the certificate from clientCertificatePath \(CLIENT_CERTIFICATE_PATH\)\. Without one, only pre-authorized download URLs are fetched, and other downloads fail: AADSTS700027: /
        ),
      ]);
    });

    it('records and logs no secret, password, token, ID, path, file URL, expiry or response body', async () => {
      const secretAndCertificate = await bot({
        clientSecret: CLIENT_SECRET,
        clientCertificatePath: certificateFiles.pfx,
        clientCertificatePassword: PFX_PASSWORD,
      });
      const secretOnly = await bot({ clientSecret: CLIENT_SECRET });
      const withSecretToken = await bot({ token: jest.fn(async (_scope: string | string[], _tenantId?: string) => TOKENS.secret) });
      const { fetch } = fakeFetch();
      const expiry = expiryIn(HOUR);
      const refusing = answeringFetch(401, { headers: JSON_TYPE, body: jsonError('unauthenticated') });

      secretAndCertificate.tokenManager.recordConfiguredCredentials();
      secretOnly.tokenManager.recordConfiguredCredentials();
      await secretAndCertificate.download(fetch, { downloadUrl: PRE_AUTHORIZED_URL });
      expect(await secretAndCertificate.download(refusing.fetch, { downloadUrl: urlWithExpiry(expiry) })).toMatchObject({
        name: 'FileAccessError',
        actor: 'app',
      });
      await secretOnly.download(fetch, { downloadUrl: PRE_AUTHORIZED_URL });
      expect(await secretOnly.download(fetch)).toMatchObject({ name: 'FileSharePointTokenError' });
      expect(await withSecretToken.download(fetch)).toMatchObject({ reason: 'clientSecretToken' });
      await secretAndCertificate.tokenManager.getAppToken(SHAREPOINT_SCOPE);

      const recorded = await recordedValues();
      const logged = ['error', 'warn', 'info', 'debug', 'trace'].flatMap((level) => log.messages(level));
      const sensitive = [
        CLIENT_SECRET,
        PFX_PASSWORD,
        pfxBase64,
        dir,
        ...Object.values(TOKENS),
        CLIENT_ID,
        CONFIGURED_TENANT,
        ATTACHMENT_TENANT,
        CONVERSATION_TENANT,
        PRE_AUTHORIZED_VALUE,
        expiry,
        SERVICE_MESSAGE,
        '/personal/',
        'test-item-id',
        'user_contoso_com',
      ];
      expect(recorded).toContain('pfx');
      expect(recorded).toContain(SHAREPOINT_SCOPE);
      expect(recorded).toContain('unauthenticated');
      expect(recorded.filter((value) => sensitive.some((text) => value.includes(text)))).toEqual([]);
      expect(logged.length).toBeGreaterThan(0);
      expect(logged.filter((message) => sensitive.some((text) => message.includes(text)))).toEqual([]);
    });
  });
});
