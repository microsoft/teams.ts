
import { AuthenticationResult, ConfidentialClientApplication, ManagedIdentityApplication, LogLevel as MSALLogLevel, NodeSystemOptions } from '@azure/msal-node';
import type { MetricAttributes } from '@opentelemetry/api';

import { ClientCredentials, CloudEnvironment, Credentials, IToken, ITokenProvider, JsonWebToken, TokenProvider, TokenProviderResult, PUBLIC, TokenCredentials, FederatedIdentityCredentials, UserManagedIdentityCredentials } from '@microsoft/teams.api';
import { ConsoleLogger, ILogger, LogLevel } from '@microsoft/teams.common';

import {
  CLIENT_CERTIFICATE_BASE64_SETTING,
  CLIENT_CERTIFICATE_PATH_SETTING,
  ClientCertificateCredentials,
  loadClientCertificate,
  LoadedClientCertificate,
} from './client-certificate';
import {
  APP_ATTRIBUTE_NAMES,
  APP_AUTH_CERTIFICATE_SOURCE,
  APP_AUTH_CREDENTIAL_KIND,
  APP_AUTH_CREDENTIAL_USE,
  AppAuthCredentialKind,
} from './diagnostics/constants';
import { recordTeamsBotAppTokenClientSecretSharePoint, recordTeamsBotConfiguredCredentials } from './diagnostics/helpers';
import { ClientSecretSharePointTokenError } from './files/download';

/**
 * Graph falls back to the multi-tenant `common` endpoint when no tenant is
 * known, unlike other scopes which fall back to the cloud's login tenant.
 */
export const DEFAULT_TENANT_FOR_GRAPH_TOKEN = 'common';
const TOKEN_EXCHANGE_SCOPE = 'api://AzureADTokenExchange/.default';

const SHAREPOINT_APP_ID_SCOPE = /^(api:\/\/)?00000003-0000-0ff1-ce00-000000000000(\/|$)/;
const SHAREPOINT_HOST_SUFFIXES = ['.sharepoint.com', '.sharepoint.us', '.sharepoint-mil.us', '.sharepoint.cn'];

const ADD_SHAREPOINT_CREDENTIAL =
  `configure a certificate with ${CLIENT_CERTIFICATE_PATH_SETTING} or ${CLIENT_CERTIFICATE_BASE64_SETTING}, ` +
  'or a federated identity credential or a managed identity with managedIdentityClientId (MANAGED_IDENTITY_CLIENT_ID)';

const MISSING_SHAREPOINT_CREDENTIAL_MESSAGE =
  'There\'s no credential for file downloads, because SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  `Only pre-authorized download URLs are fetched, and other downloads fail. To fix this, ${ADD_SHAREPOINT_CREDENTIAL}.`;

const APP_TOKEN_CLIENT_SECRET_SHAREPOINT_MESSAGE =
  'getAppToken returned a token issued for a client secret for a SharePoint scope. SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  'To download a file, use the file helpers on ctx.files, which get the SharePoint token with a certificate, ' +
  'a federated identity credential or a managed identity.';

const BOTH_CERTIFICATE_SETTINGS_MESSAGE =
  `Both ${CLIENT_CERTIFICATE_PATH_SETTING} and ${CLIENT_CERTIFICATE_BASE64_SETTING} are set. Using ${CLIENT_CERTIFICATE_PATH_SETTING}.`;

const CLIENT_SECRET_SHAREPOINT_TOKEN_MESSAGE =
  'The token function returned a SharePoint token issued for a client secret, so it isn\'t sent. SharePoint doesn\'t support tokens issued for a client secret for file downloads. ' +
  `To fix this, ${ADD_SHAREPOINT_CREDENTIAL}. File downloads then use it instead of the token function. ` +
  'Without one, only pre-authorized download URLs are fetched, and other downloads fail.';

const NO_TOKEN_RETURNED = 'no token was returned';

const MSAL_LOG_LEVEL_TO_LOG_LEVEL: Record<MSALLogLevel, LogLevel> = {
  [MSALLogLevel.Error]: 'error',
  [MSALLogLevel.Warning]: 'warn',
  [MSALLogLevel.Info]: 'info',
  [MSALLogLevel.Verbose]: 'debug',
  [MSALLogLevel.Trace]: 'trace'
};
const LOG_LEVEL_TO_MSAL_LOG_LEVEL: Record<LogLevel, MSALLogLevel> = {
  'error': MSALLogLevel.Error,
  'warn': MSALLogLevel.Warning,
  'info': MSALLogLevel.Info,
  'debug': MSALLogLevel.Verbose,
  'trace': MSALLogLevel.Trace
};

type MSALLoggerOptions = NodeSystemOptions['loggerOptions'];

/**
 * The credentials the file download helpers can use for SharePoint tokens.
 * Only these can be a certificate, and they're never a client secret, because
 * SharePoint doesn't support tokens issued for a client secret for file downloads.
 */
type SharePointCredentials = Exclude<Credentials, ClientCredentials> | ClientCertificateCredentials;

/** The bot's main credentials or its SharePoint credentials. */
type AnyCredentials = Credentials | SharePointCredentials;

// Type guard functions
function isClientCredentials(credentials: AnyCredentials): credentials is ClientCredentials {
  return 'clientSecret' in credentials;
}

function isClientCertificateCredentials(credentials: AnyCredentials): credentials is ClientCertificateCredentials {
  return 'clientCertificatePath' in credentials || 'clientCertificateBase64' in credentials;
}

function isTokenCredentials(credentials: AnyCredentials): credentials is TokenCredentials {
  return 'token' in credentials;
}

function isFederatedIdentityCredentials(credentials: AnyCredentials): credentials is FederatedIdentityCredentials {
  return 'managedIdentityType' in credentials;
}

/** The setting the certificate comes from, as written in the logs. */
function certificateSettingOf(credentials: ClientCertificateCredentials) {
  return credentials.clientCertificatePath ? CLIENT_CERTIFICATE_PATH_SETTING : CLIENT_CERTIFICATE_BASE64_SETTING;
}

/** How the credentials are named in the logs. Never includes a secret or a thumbprint. */
function describeCredentials(credentials: SharePointCredentials) {
  if (isClientCertificateCredentials(credentials)) {
    return `the certificate from ${certificateSettingOf(credentials)}`;
  } else if (isTokenCredentials(credentials)) {
    return 'the token function';
  } else if (isFederatedIdentityCredentials(credentials)) {
    return credentials.managedIdentityType === 'system'
      ? 'a federated identity credential through the system-assigned managed identity'
      : `a federated identity credential through the managed identity ${credentials.managedIdentityClientId}`;
  }

  return `the managed identity ${credentials.clientId}`;
}

/** The kind of credential, as reported in telemetry. */
function credentialKindOf(credentials: AnyCredentials | undefined): AppAuthCredentialKind {
  if (!credentials) {
    return APP_AUTH_CREDENTIAL_KIND.none;
  } else if (isClientCredentials(credentials)) {
    return APP_AUTH_CREDENTIAL_KIND.clientSecret;
  } else if (isClientCertificateCredentials(credentials)) {
    return APP_AUTH_CREDENTIAL_KIND.certificate;
  } else if (isTokenCredentials(credentials)) {
    return APP_AUTH_CREDENTIAL_KIND.tokenFunction;
  } else if (isFederatedIdentityCredentials(credentials)) {
    return APP_AUTH_CREDENTIAL_KIND.federatedIdentity;
  }

  return APP_AUTH_CREDENTIAL_KIND.managedIdentity;
}

/**
 * Where the certificate comes from, as reported in telemetry. A file's format
 * is only known once it has loaded.
 */
function certificateSourceOf(credentials: ClientCertificateCredentials, certificate?: LoadedClientCertificate) {
  if (!credentials.clientCertificatePath) {
    return APP_AUTH_CERTIFICATE_SOURCE.base64;
  }

  return certificate?.format;
}

/** Why a SharePoint token request failed, as written in the warnings. */
function failureReasonOf(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Whether a scope is for SharePoint: SharePoint's app ID, optionally after
 * `api://`, or an http(s) URL on a SharePoint host, such as
 * `https://contoso.sharepoint.com/.default`.
 */
export function isSharePointScope(scope: string): boolean {
  const value = scope.toLowerCase();
  if (SHAREPOINT_APP_ID_SCOPE.test(value)) {
    return true;
  }

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }

  const host = url.hostname.replace(/\.$/, '');
  return (url.protocol === 'https:' || url.protocol === 'http:') &&
    SHAREPOINT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/**
 * How a token's client authenticated. The SDK reads Entra's `appidacr` (or
 * `azpacr` in v2 tokens) to tell whether a token was issued for a client
 * secret: "1" is a client secret, "2" a certificate or client assertion.
 * File downloads never send a client secret's token.
 */
function clientAuthMethodOf(token: string): string | undefined {
  try {
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const value = claims?.appidacr ?? claims?.azpacr;
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** The settings, from the options or the environment, that the SharePoint credentials are picked from. */
type SharePointCredentialOptions = {
  readonly clientCertificatePath?: string;
  readonly clientCertificateBase64?: string;
  readonly clientCertificatePassword?: string;
  readonly sendX5C: boolean;
  readonly token?: TokenProvider;
  readonly managedIdentityClientId?: TokenManagerOptions['managedIdentityClientId'];
};

export type TokenManagerOptions = {
  readonly clientId?: string;
  readonly clientSecret?: string;
  /**
   * Path to a PEM or PFX (PKCS#12) file holding the certificate and its private
   * key. The format is read from the content. Only used for the SharePoint
   * tokens the file download helpers send, not for the bot's other tokens, and
   * only when `managedIdentityClientId` isn't set.
   * Uses environment variable CLIENT_CERTIFICATE_PATH if not explicitly provided.
   */
  readonly clientCertificatePath?: string;
  /**
   * The certificate and its private key as a base64-encoded PFX (PKCS#12). Used
   * when `clientCertificatePath` isn't set, and like it, only for file downloads.
   * Uses environment variable CLIENT_CERTIFICATE_BASE64 if not explicitly provided.
   */
  readonly clientCertificateBase64?: string;
  /**
   * Password for an encrypted PEM private key or a PFX.
   * Uses environment variable CLIENT_CERTIFICATE_PASSWORD if not explicitly provided.
   */
  readonly clientCertificatePassword?: string;
  /**
   * Send the certificate chain (x5c) with each token request. Defaults to false.
   * Uses environment variable SEND_X5C (`true` or `false`) if not explicitly provided.
   */
  readonly sendX5C?: boolean;
  readonly tenantId?: string;
  readonly token?: TokenProvider;
  managedIdentityClientId?: 'system' | (string & {});
  readonly cloud?: CloudEnvironment;
};

export class TokenManager {
  readonly credentials?: Credentials;
  /**
   * The credentials the file download helpers use for SharePoint tokens. Never
   * a client secret, because SharePoint doesn't support tokens issued for a
   * client secret for file downloads.
   * `undefined` when the app has no other credential.
   */
  private readonly sharePointCredentials?: SharePointCredentials;
  private logger: ILogger;
  private _msalLogger: ILogger;
  private cloud: CloudEnvironment;
  private confidentialClientsByTenantId: Record<string, ConfidentialClientApplication> = {};
  private clientCertificateClientsByTenantId: Record<string, ConfidentialClientApplication> = {};
  private federatedIdentityClientsByTenantId: Record<string, ConfidentialClientApplication> = {};
  private agenticAppClientsByTenantAndAppId: Record<string, ConfidentialClientApplication> = {};
  private managedIdentityClient: ManagedIdentityApplication | null = null;
  private clientCertificate?: LoadedClientCertificate;
  private warnedClientSecretSharePointToken = false;
  private warnedAppTokenClientSecretSharePoint = false;
  private warnedSharePointDownloadFailed = false;

  constructor(options: TokenManagerOptions, logger: ILogger) {
    this.logger = logger.child('TokenManager') ?? new ConsoleLogger('TokenManager');
    this._msalLogger = this.logger.child('azure/msal-node', {
      // Msal logging is fairly noisy. So we keep it quiet unless the user
      // explicitly turns it on
      pattern: '-azure/msal-node'
    });
    this.cloud = options.cloud ?? PUBLIC;
    this.credentials = this.initializeCredentials(options);
    const sharePointOptions = this.resolveSharePointOptions(options);
    this.sharePointCredentials = this.initializeSharePointCredentials(sharePointOptions, this.credentials);
    this.logSharePointCredentials(sharePointOptions);
  }

  /**
   * @internal
   * The kind of credential the file download helpers use for SharePoint
   * tokens, as reported in telemetry.
   */
  get sharePointCredentialKind(): AppAuthCredentialKind {
    return credentialKindOf(this.sharePointCredentials);
  }

  async getBotToken(): Promise<IToken | null> {
    return await this.getToken(this.cloud.botScope, this.resolveTenantId(undefined, this.cloud.loginTenant));
  }

  async getAppToken(scope: string, tenantId?: string): Promise<IToken | null> {
    const token = await this.getToken(scope, this.resolveTenantId(tenantId, this.cloud.loginTenant));
    this.noteClientSecretTokenForSharePoint(scope, token);
    return token;
  }

  async getGraphToken(tenantId?: string): Promise<IToken | null> {
    return await this.getToken(this.cloud.graphScope, this.resolveTenantId(tenantId, DEFAULT_TENANT_FOR_GRAPH_TOKEN));
  }

  /**
   * Acquires the app-only token the file download helpers send to SharePoint
   * with a file's download URL. Nothing else uses these credentials.
   *
   * SharePoint doesn't support tokens issued for a client secret for file
   * downloads, so this never uses one. It uses the first that's set: a federated identity credential or
   * managed identity in `managedIdentityClientId`, the certificate, the `token`
   * function, or the bot's managed identity. That holds even when a client
   * secret is configured and used for other tokens.
   *
   * @param scope the scope to request, e.g. `https://contoso.sharepoint.com/.default`.
   * @param tenantId the tenant to acquire the token in.
   * @returns the token, or `null` when the app has no such credential.
   * @throws {ClientSecretSharePointTokenError} when the `token` function
   * returned a token issued for a client secret. It isn't returned, because
   * SharePoint doesn't support it for file downloads.
   */
  async getSharePointToken(scope: string, tenantId?: string): Promise<IToken | null> {
    const credentials = this.sharePointCredentials;
    if (!credentials) {
      return null;
    }

    // Only the download helpers call this, which is why the warning says "file download".
    let token: IToken | null;
    try {
      token = await this.getSharePointTokenWith(
        credentials,
        scope,
        this.resolveTenantId(tenantId, this.cloud.loginTenant)
      );
    } catch (err) {
      // A secret's token already has its own warning.
      if (!(err instanceof ClientSecretSharePointTokenError)) {
        this.warnSharePointDownloadFailed(credentials, failureReasonOf(err));
      }
      throw err;
    }

    if (!token) {
      this.warnSharePointDownloadFailed(credentials, NO_TOKEN_RETURNED);
    }

    return token;
  }

  /**
   * @internal
   * Reports the kinds of credential configured, for telemetry. Never a secret,
   * a path or a thumbprint. Called when the app initializes rather than from
   * the constructor, because apps often set up OpenTelemetry after creating
   * the app, and a gauge created before that would never report.
   */
  recordConfiguredCredentials() {
    const sharePoint: MetricAttributes = {
      [APP_ATTRIBUTE_NAMES.authCredentialUse]: APP_AUTH_CREDENTIAL_USE.sharePoint,
      [APP_ATTRIBUTE_NAMES.authCredentialKind]: credentialKindOf(this.sharePointCredentials),
    };

    if (this.sharePointCredentials && isClientCertificateCredentials(this.sharePointCredentials)) {
      const source = certificateSourceOf(this.sharePointCredentials, this.clientCertificate);
      if (source) {
        sharePoint[APP_ATTRIBUTE_NAMES.authCertificateSource] = source;
      }
    }

    recordTeamsBotConfiguredCredentials([
      {
        [APP_ATTRIBUTE_NAMES.authCredentialUse]: APP_AUTH_CREDENTIAL_USE.main,
        [APP_ATTRIBUTE_NAMES.authCredentialKind]: credentialKindOf(this.credentials),
      },
      sharePoint,
    ]);
  }

  /**
   * Acquires an Agentic User-scoped token.
   *
   * @param scope the scope to request the final token for.
   * @param agenticAppId the agentic app ID that owns the user.
   * @param agenticUserId the agentic user ID to act as.
   * @param tenantId the tenant to acquire the token in. Defaults to the tenant
   * configured on the credentials.
   * @returns the token, or `null` when the app has no credentials configured.
   */
  async getAgenticUserToken(
    scope: string,
    agenticAppId: string,
    agenticUserId: string,
    tenantId?: string
  ): Promise<IToken | null> {
    if (!this.credentials) {
      return null;
    }

    const resolvedAgenticAppId = this.requireAgenticAppId(agenticAppId, 'AgenticUser');
    const resolvedAgenticUserId = this.requireAgenticUserId(agenticUserId);
    const resolvedTenantId = this.resolveAgenticTenantId(tenantId, 'AgenticUser');

    if (isTokenCredentials(this.credentials)) {
      const getAgenticUserToken = this.requireTokenProviderCapability(
        this.credentials,
        'getAgenticUserToken',
        'AgenticUser'
      );
      return this.toProviderToken(await getAgenticUserToken(scope, resolvedAgenticAppId, resolvedAgenticUserId, resolvedTenantId));
    }

    this.requireClientCredentials(this.credentials, 'AgenticUser');

    const blueprintAssertion = this.blueprintAssertionFor(resolvedAgenticAppId, resolvedTenantId);

    // Rung 2: an app token, requested for the exchange scope so it can
    // be presented as the subject assertion for the user exchange below.
    const { client, token: appToken } = await this.acquireAgenticAppToken(
      TOKEN_EXCHANGE_SCOPE,
      resolvedAgenticAppId,
      resolvedTenantId,
      blueprintAssertion
    );

    // Rung 3: redeem the app token for an Agentic User token.
    const userResult = await client.acquireTokenByUserFederatedIdentityCredential({
      scopes: [scope],
      assertion: appToken,
      userObjectId: resolvedAgenticUserId,
      clientAssertion: await blueprintAssertion(),
    });

    return new JsonWebToken(
      this.getAccessTokenOrThrow(userResult, 'Agent token exchange step 3 failed')
    );
  }

  /**
   * Acquires an agentic app-scoped token.
   *
   * @param scope the scope to request the final token for.
   * @param agenticAppId the agentic app ID to act as.
   * @param tenantId the tenant to acquire the token in. Defaults to the tenant
   * configured on the credentials.
   * @returns the token, or `null` when the app has no credentials configured.
   */
  async getAgenticAppToken(
    scope: string,
    agenticAppId: string,
    tenantId?: string
  ): Promise<IToken | null> {
    if (!this.credentials) {
      return null;
    }

    const resolvedAgenticAppId = this.requireAgenticAppId(agenticAppId, 'AgenticApp');
    const resolvedTenantId = this.resolveAgenticTenantId(tenantId, 'AgenticApp');

    if (isTokenCredentials(this.credentials)) {
      const getAgenticAppToken = this.requireTokenProviderCapability(
        this.credentials,
        'getAgenticAppToken',
        'AgenticApp'
      );
      return this.toProviderToken(await getAgenticAppToken(scope, resolvedAgenticAppId, resolvedTenantId));
    }

    this.requireClientCredentials(this.credentials, 'AgenticApp');

    const { token } = await this.acquireAgenticAppToken(
      scope,
      resolvedAgenticAppId,
      resolvedTenantId,
      this.blueprintAssertionFor(resolvedAgenticAppId, resolvedTenantId)
    );
    return new JsonWebToken(token);
  }

  /**
   * Rung 1 of the agentic token ladder: an ordinary confidential-client grant
   * for the app's own credentials, requesting the token exchange scope with an
   * `fmiPath` naming the agentic app.
   *
   * Returned as a callback rather than a token because MSAL resolves client
   * assertions lazily and re-invokes them when the assertion expires.
   */
  private blueprintAssertionFor(agenticAppId: string, tenantId: string) {
    return async () => {
      const confidentialClient = this.getConfidentialClient(this.credentials as ClientCredentials, tenantId);
      const result = await confidentialClient.acquireTokenByClientCredential({
        scopes: [TOKEN_EXCHANGE_SCOPE],
        fmiPath: agenticAppId,
      });
      return this.getAccessTokenOrThrow(result, 'Agent token exchange step 1 failed');
    };
  }

  /**
   * Rung 2 of the agentic token ladder: a client-credentials grant made *as the
   * agentic app*, authenticated by the rung 1 blueprint assertion.
   *
   * Also returns the MSAL client so callers that need to climb to rung 3 can
   * reuse it instead of re-resolving it.
   */
  private async acquireAgenticAppToken(
    scope: string,
    agenticAppId: string,
    tenantId: string,
    blueprintAssertion: () => Promise<string>
  ) {
    const client = this.getAgenticAppClient(tenantId, agenticAppId, blueprintAssertion);
    const result = await client.acquireTokenByClientCredential({ scopes: [scope] });

    return {
      client,
      token: this.getAccessTokenOrThrow(result, 'Agent token exchange step 2 failed'),
    };
  }

  private requireAgenticAppId(agenticAppId: string | undefined, tokenLabel: string) {
    if (!agenticAppId) {
      throw new Error(`agenticAppId is required to get an ${tokenLabel} token`);
    }

    return agenticAppId;
  }

  private requireAgenticUserId(agenticUserId: string | undefined) {
    if (!agenticUserId) {
      throw new Error('agenticUserId is required to get an AgenticUser token');
    }

    return agenticUserId;
  }

  private resolveAgenticTenantId(tenantId: string | undefined, tokenLabel: string) {
    const resolved = tenantId ?? this.credentials?.tenantId;
    if (!resolved) {
      throw new Error(`tenantId is required to get an ${tokenLabel} token`);
    }

    return resolved;
  }

  private requireClientCredentials(credentials: Credentials, tokenLabel: string): ClientCredentials {
    if (!isClientCredentials(credentials)) {
      throw new Error(`${tokenLabel} tokens require ClientCredentials`);
    }

    return credentials;
  }

  private initializeCredentials(options: TokenManagerOptions): Credentials | undefined {
    const clientId = options.clientId ?? process.env.CLIENT_ID;
    const tenantId = options.tenantId ?? process.env.TENANT_ID;
    const clientSecret = options.clientSecret ?? process.env.CLIENT_SECRET;
    const token = options.token;
    const managedIdentityClientId = options.managedIdentityClientId ?? (process.env.MANAGED_IDENTITY_CLIENT_ID as TokenManagerOptions['managedIdentityClientId']);

    if (clientId && clientSecret) {
      this.logger.debug('Using Client Credentials auth');
      return {
        clientId,
        clientSecret,
        tenantId,
      };
    } else if (clientId && token) {
      this.logger.debug(('Using custom token factory auth'));
      return {
        clientId,
        tenantId,
        token,
      };
    } else if (clientId && !clientSecret) {
      if (managedIdentityClientId == null || managedIdentityClientId.toLowerCase() === clientId.toLowerCase()) {
        this.logger.debug('Using user managed identity auth');
        return {
          clientId,
          tenantId
        };
      } else {
        const identityType = managedIdentityClientId === 'system' ? 'system' : 'user' as const;
        this.logger.debug(`Using Federated Identity Credentials auth (${identityType})`);
        return {
          clientId,
          tenantId,
          managedIdentityClientId,
          managedIdentityType: identityType,
        };
      }
    }

    return undefined;
  }

  private resolveSharePointOptions(options: TokenManagerOptions): SharePointCredentialOptions {
    return {
      clientCertificatePath: options.clientCertificatePath ?? process.env.CLIENT_CERTIFICATE_PATH,
      clientCertificateBase64: options.clientCertificateBase64 ?? process.env.CLIENT_CERTIFICATE_BASE64,
      clientCertificatePassword: options.clientCertificatePassword ?? process.env.CLIENT_CERTIFICATE_PASSWORD,
      sendX5C: options.sendX5C ?? process.env.SEND_X5C?.trim().toLowerCase() === 'true',
      token: options.token,
      managedIdentityClientId: options.managedIdentityClientId ?? (process.env.MANAGED_IDENTITY_CLIENT_ID as TokenManagerOptions['managedIdentityClientId']),
    };
  }

  /**
   * Picks the credentials for the SharePoint tokens the file download helpers
   * send. Uses the first that's set: `managedIdentityClientId` (a federated
   * identity credential, or the bot's own managed identity when it's the bot's
   * client ID), then the certificate, then the `token` function, then
   * {@link credentials} unless they're a client secret. So the certificate is
   * only used when `managedIdentityClientId` isn't set. Never a client secret,
   * and never changes {@link credentials}.
   */
  private initializeSharePointCredentials(
    options: SharePointCredentialOptions,
    credentials: Credentials | undefined
  ): SharePointCredentials | undefined {
    if (!credentials) {
      return undefined;
    }

    const { clientId, tenantId } = credentials;
    const { token, managedIdentityClientId } = options;
    if (managedIdentityClientId) {
      return this.managedIdentityCredentialsFor(clientId, tenantId, managedIdentityClientId);
    }

    const certificateCredentials = this.certificateCredentialsFor(clientId, tenantId, options);
    if (certificateCredentials) {
      return certificateCredentials;
    } else if (token) {
      return { clientId, tenantId, token };
    } else if (!isClientCredentials(credentials)) {
      return credentials;
    }

    return undefined;
  }

  private certificateCredentialsFor(
    clientId: string,
    tenantId: string | undefined,
    options: SharePointCredentialOptions
  ): ClientCertificateCredentials | undefined {
    const { clientCertificatePath, clientCertificateBase64, clientCertificatePassword, sendX5C } = options;

    if (!clientCertificatePath && !clientCertificateBase64) {
      return undefined;
    }

    return {
      clientId,
      tenantId,
      ...(clientCertificatePath ? { clientCertificatePath } : { clientCertificateBase64 }),
      clientCertificatePassword,
      sendX5C,
    };
  }

  /**
   * Logs which credentials the file download helpers use for SharePoint tokens,
   * once, when the bot starts. When that's the certificate, it's loaded first,
   * so a problem with it shows up now instead of on the first download. That
   * problem is logged as an error, not thrown, in place of the line naming the
   * credentials. A certificate that isn't used, because
   * `managedIdentityClientId` is set, is neither loaded nor logged.
   */
  private logSharePointCredentials(options: SharePointCredentialOptions) {
    if (!this.credentials) {
      return;
    }

    if (this.sharePointCredentials && isClientCertificateCredentials(this.sharePointCredentials)) {
      if (options.clientCertificatePath && options.clientCertificateBase64) {
        this.logger.warn(BOTH_CERTIFICATE_SETTINGS_MESSAGE);
      }

      try {
        this.loadCertificate(this.sharePointCredentials);
      } catch (err) {
        this.logger.error(`${(err as Error).message}. File downloads won't get a token until this is fixed.`);
        return;
      }
    }

    if (this.sharePointCredentials) {
      this.logger.info(`Using ${this.describe(this.sharePointCredentials)} for file downloads.`);
    } else {
      this.logger.warn(MISSING_SHAREPOINT_CREDENTIAL_MESSAGE);
    }
  }

  /**
   * Counts, and warns once about, a token issued for a client secret that
   * getAppToken returns for a SharePoint scope, since SharePoint doesn't
   * support tokens issued for a client secret for file downloads.
   * Only reads the token's claims, so it adds no token request, certificate
   * load or network call, and it never throws.
   */
  private noteClientSecretTokenForSharePoint(scope: string, token: IToken | null) {
    try {
      if (!token || !isSharePointScope(scope) || clientAuthMethodOf(token.toString()) !== '1') {
        return;
      }

      recordTeamsBotAppTokenClientSecretSharePoint();
      if (!this.warnedAppTokenClientSecretSharePoint) {
        this.warnedAppTokenClientSecretSharePoint = true;
        this.logger.warn(APP_TOKEN_CLIENT_SECRET_SHAREPOINT_MESSAGE);
      }
    } catch {
      // Logging only. getAppToken returns the token whatever happens here.
    }
  }

  private describe(credentials: SharePointCredentials) {
    return describeCredentials(credentials);
  }

  private managedIdentityCredentialsFor(
    clientId: string,
    tenantId: string | undefined,
    managedIdentityClientId: TokenManagerOptions['managedIdentityClientId']
  ): UserManagedIdentityCredentials | FederatedIdentityCredentials {
    if (managedIdentityClientId == null || managedIdentityClientId.toLowerCase() === clientId.toLowerCase()) {
      return {
        clientId,
        tenantId
      };
    }

    const identityType = managedIdentityClientId === 'system' ? 'system' : 'user' as const;
    return {
      clientId,
      tenantId,
      managedIdentityClientId,
      managedIdentityType: identityType,
    };
  }

  private async getToken(scope: string, tenantId: string): Promise<IToken | null> {
    if (!this.credentials) {
      return null;
    }

    if (isClientCredentials(this.credentials)) {
      return this.getTokenWithClientCredentials(this.credentials, scope, tenantId);
    } else if (isTokenCredentials(this.credentials)) {
      return this.getTokenWithTokenProvider(this.credentials, scope, tenantId);
    } else if (isFederatedIdentityCredentials(this.credentials)) {
      return this.getTokenWithFederatedCredentials(this.credentials, scope, tenantId);
    } else {
      return this.getTokenWithManagedIdentity(this.credentials, scope);
    }

  }

  /** Warns, once, that a file download couldn't get a SharePoint token. */
  private warnSharePointDownloadFailed(credentials: SharePointCredentials, reason: string) {
    if (!this.warnedSharePointDownloadFailed) {
      this.warnedSharePointDownloadFailed = true;
      this.logger.warn(
        `A file download couldn't get a SharePoint token with ${this.describe(credentials)}. ` +
        `Without one, only pre-authorized download URLs are fetched, and other downloads fail: ${reason}`
      );
    }
  }

  /**
   * Gets a SharePoint token. A token issued for a client secret is never
   * returned, because SharePoint doesn't support it for file downloads: this
   * warns once and throws
   * {@link ClientSecretSharePointTokenError} instead.
   */
  private async getSharePointTokenWith(credentials: SharePointCredentials, scope: string, tenantId: string): Promise<IToken | null> {
    const token = await this.getTokenWith(credentials, scope, tenantId);

    if (token && clientAuthMethodOf(token.toString()) === '1') {
      if (!this.warnedClientSecretSharePointToken) {
        this.warnedClientSecretSharePointToken = true;
        this.logger.warn(CLIENT_SECRET_SHAREPOINT_TOKEN_MESSAGE);
      }

      throw new ClientSecretSharePointTokenError();
    }

    return token;
  }

  /**
   * Gets a token with the given credentials. Only the SharePoint credentials
   * come through here. The bot's other tokens go through {@link getToken}.
   */
  private async getTokenWith(credentials: SharePointCredentials, scope: string, tenantId: string): Promise<IToken | null> {
    if (isClientCertificateCredentials(credentials)) {
      return this.getTokenWithClientCertificate(credentials, scope, tenantId);
    } else if (isTokenCredentials(credentials)) {
      return this.getTokenWithTokenProvider(credentials, scope, tenantId);
    } else if (isFederatedIdentityCredentials(credentials)) {
      return this.getTokenWithFederatedCredentials(credentials, scope, tenantId);
    } else {
      return this.getTokenWithManagedIdentity(credentials, scope);
    }
  }

  private async getTokenWithClientCredentials(credentials: ClientCredentials, scope: string, tenantId: string): Promise<IToken | null> {
    const confidentialClient = this.getConfidentialClient(credentials, tenantId);
    const result = await confidentialClient.acquireTokenByClientCredential({ scopes: [scope] });
    return this.handleTokenResponse(result);
  }

  private async getTokenWithClientCertificate(credentials: ClientCertificateCredentials, scope: string, tenantId: string): Promise<IToken | null> {
    const confidentialClient = this.getClientCertificateClient(credentials, tenantId);
    const result = await confidentialClient.acquireTokenByClientCredential({ scopes: [scope] });
    return this.handleTokenResponse(result);
  }

  private async getTokenWithTokenProvider(credentials: TokenCredentials, scope: string, tenantId: string): Promise<IToken | null> {
    const provider = credentials.token;
    const token = typeof provider === 'function'
      ? await provider(scope, tenantId)
      : await provider.getAppToken(scope, tenantId);
    return this.toProviderToken(token);
  }

  /**
   * Normalizes whatever a token provider returned into an `IToken`. `null` /
   * `undefined` pass through as `null`.
   */
  private toProviderToken(value: TokenProviderResult): IToken | null {
    if (value == null) {
      return null;
    }

    return new JsonWebToken(typeof value === 'string' ? value : value.toString());
  }

  /**
   * Resolves a capability off a custom token provider, or throws when it is
   * missing rather than falling back under an identity the caller did not ask for.
   */
  private requireTokenProviderCapability<K extends keyof ITokenProvider>(
    credentials: TokenCredentials,
    capability: K,
    tokenLabel: string
  ): NonNullable<ITokenProvider[K]> {
    const provider = credentials.token;
    const method = typeof provider === 'function' ? undefined : provider[capability];

    if (!method) {
      throw new Error(
        `${tokenLabel} tokens require a token provider implementing \`${capability}\`. ` +
        'The configured `token` credential does not, and returning an app-only token instead ' +
        'would authenticate as the app under the wrong identity.'
      );
    }

    return method.bind(provider) as NonNullable<ITokenProvider[K]>;
  }

  private async getTokenWithManagedIdentity(credentials: UserManagedIdentityCredentials, scope: string) {
    const managedIdentityClient = this.getManagedIdentityClient(credentials);
    // Resource doesn't need the ./default suffix
    const resource = scope.replace('/.default', '');
    const result = await managedIdentityClient.acquireToken({
      resource
    });
    return this.handleTokenResponse(result);
  }

  private async getTokenWithFederatedCredentials(credentials: FederatedIdentityCredentials, scope: string, tenantId: string) {
    const confidentialClient = this.getFederatedIdentityClient(credentials, tenantId);
    const result = await confidentialClient.acquireTokenByClientCredential({ scopes: [scope] });
    return this.handleTokenResponse(result);
  }

  private resolveTenantId(tenantId: string | undefined, defaultTenantId: string) {
    return tenantId || this.credentials?.tenantId || defaultTenantId;
  }

  private getConfidentialClient(credentials: ClientCredentials, tenantId: string) {
    const cachedClient = this.confidentialClientsByTenantId[tenantId];
    if (cachedClient) {
      return cachedClient;
    }

    const client = new ConfidentialClientApplication({
      auth: {
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        authority: `${this.cloud.loginEndpoint}/${tenantId}`
      },
      system: {
        loggerOptions: this.buildLoggerOptions()
      }
    });
    this.confidentialClientsByTenantId[tenantId] = client;
    return client;
  }

  private getClientCertificateClient(credentials: ClientCertificateCredentials, tenantId: string) {
    const cachedClient = this.clientCertificateClientsByTenantId[tenantId];
    if (cachedClient) {
      return cachedClient;
    }

    const { thumbprintSha256, privateKey, x5c } = this.loadCertificate(credentials);
    const client = new ConfidentialClientApplication({
      auth: {
        clientId: credentials.clientId,
        clientCertificate: { thumbprintSha256, privateKey, ...(credentials.sendX5C ? { x5c } : {}) },
        authority: `${this.cloud.loginEndpoint}/${tenantId}`
      },
      system: {
        loggerOptions: this.buildLoggerOptions()
      }
    });
    this.clientCertificateClientsByTenantId[tenantId] = client;
    return client;
  }

  /**
   * Loads the certificate, at startup, and keeps it. A failure isn't kept, so
   * the next token request tries again, in case the file shows up later.
   */
  private loadCertificate(credentials: ClientCertificateCredentials) {
    if (!this.clientCertificate) {
      try {
        this.clientCertificate = loadClientCertificate(credentials);
      } catch (err) {
        const reason = failureReasonOf(err).replace(/\.$/, '');
        throw new Error(`Couldn't load the certificate from ${certificateSettingOf(credentials)}: ${reason}`, { cause: err });
      }
    }

    return this.clientCertificate;
  }

  private getFederatedIdentityClient(credentials: FederatedIdentityCredentials, tenantId: string) {
    const cachedClient = this.federatedIdentityClientsByTenantId[tenantId];
    if (cachedClient) {
      return cachedClient;
    }

    const client = new ConfidentialClientApplication({
      auth: {
        clientId: credentials.clientId,
        clientAssertion: async () => {
          const managedIdentityTokenRes = await this.getManagedIdentityClient(credentials).acquireToken({ resource: 'api://AzureADTokenExchange' });
          if (!managedIdentityTokenRes) {
            throw new Error('Failed to acquire managed identity exchange token for federated identity credential');
          }
          return managedIdentityTokenRes.accessToken;
        },
        authority: `${this.cloud.loginEndpoint}/${tenantId}`
      },
      system: {
        loggerOptions: this.buildLoggerOptions()
      }
    });
    this.federatedIdentityClientsByTenantId[tenantId] = client;
    return client;
  }

  private getAgenticAppClient(tenantId: string, agenticAppId: string, clientAssertion: () => Promise<string>) {
    const cacheKey = `${tenantId}:${agenticAppId}`;
    const cachedClient = this.agenticAppClientsByTenantAndAppId[cacheKey];
    if (cachedClient) {
      return cachedClient;
    }

    const client = new ConfidentialClientApplication({
      auth: {
        clientId: agenticAppId,
        clientAssertion,
        authority: `${this.cloud.loginEndpoint}/${tenantId}`
      },
      system: {
        loggerOptions: this.buildLoggerOptions()
      }
    });
    this.agenticAppClientsByTenantAndAppId[cacheKey] = client;
    return client;
  }

  private getManagedIdentityClient(credentials: UserManagedIdentityCredentials | FederatedIdentityCredentials): ManagedIdentityApplication {
    if (this.managedIdentityClient) {
      return this.managedIdentityClient;
    }

    if (isFederatedIdentityCredentials(credentials)) {
      if (credentials.managedIdentityType === 'user') {
        this.managedIdentityClient = new ManagedIdentityApplication({
          managedIdentityIdParams: {
            userAssignedClientId: credentials.managedIdentityClientId
          },
          system: {
            loggerOptions: this.buildLoggerOptions()
          }
        });
      } else {
        this.managedIdentityClient = new ManagedIdentityApplication(
          {
            managedIdentityIdParams: undefined, //no options automatically indicates system assigned managed identity
            system: {
              loggerOptions: this.buildLoggerOptions()
            }

          }
        );
      }
    } else {
      this.managedIdentityClient = new ManagedIdentityApplication({
        managedIdentityIdParams: {
          userAssignedClientId: credentials.clientId
        },
        system: {
          loggerOptions: this.buildLoggerOptions()
        }
      });
    }

    return this.managedIdentityClient;
  }

  private handleTokenResponse(result: AuthenticationResult | null) {
    if (!result) {
      throw new Error('Failed to get token');
    }

    return new JsonWebToken(result.accessToken);
  }

  private getAccessTokenOrThrow(result: AuthenticationResult | null, errorPrefix: string): string {
    if (!result?.accessToken) {
      throw new Error(`${errorPrefix}: Failed to get token`);
    }

    return result.accessToken;
  }

  private buildLoggerOptions(): MSALLoggerOptions {
    return {
      logLevel: this.logger.loggerOptions?.level != null ? LOG_LEVEL_TO_MSAL_LOG_LEVEL[this.logger.loggerOptions.level] : undefined,
      loggerCallback: (level, message) => {
        // There's a bug in MSAL where it warns this on all requests.
        // https://github.com/AzureAD/microsoft-authentication-library-for-js/issues/7917
        if (message.endsWith('Warning - No client info in response')) {
          return;
        }
        this._msalLogger.log(MSAL_LOG_LEVEL_TO_LOG_LEVEL[level], message);
      },
      piiLoggingEnabled: false,
    };
  }
}
