import type {
  AgenticIdentity,
  ApiClientSettings,
  CloudEnvironment,
  StripMentionsTextOptions,
  TokenProvider,
} from '@microsoft/teams.api';
import type {
  Client as HttpClient,
  ClientOptions as HttpClientOptions,
  ILogger,
  IStorage,
} from '@microsoft/teams.common';

import type { IAgent365BaggageOptions } from './diagnostics/agent365-baggage';
import type { IHttpServerAdapter } from './http/adapter';
import type { OAuthSettings } from './oauth';
import type { SocketModeOptions } from './socket-mode';
import type { StateOptions } from './state';
import type { IPlugin, ReplyMode } from './types';

/**
 * Options for proactive app sends and replies.
 */
export type AppSendOptions = {
  /**
   * Teams backend service URL to use for this proactive send or reply only.
   * Omit or use `undefined` to use the app's configured service URL.
   * Does not change the app's API client or the URL used by other calls.
   */
  readonly serviceUrl?: string;

  /**
   * Agentic identity scope to use when acquiring tokens for this send.
   */
  readonly agenticIdentity?: AgenticIdentity;
};

/**
 * Options for creating an Agent 365 operation identity from app configuration.
 */
export type AppGetAgenticIdentityOptions = {
  /**
   * ID of the agentic app represented by this identity, when available/needed.
   * Omit or use `null` for blueprint-level scopes.
   */
  readonly agenticAppId?: string | null;

  /**
   * Entra object ID of the user-backed agentic identity, when the operation
   * acts on behalf of a user. Omit or use `null` for app-backed or
   * blueprint-level scopes.
   */
  readonly agenticUserId?: string | null;

  /**
   * Tenant ID for token acquisition. Defaults to the app's resolved credentials
   * or configured `tenantId`.
   */
  readonly tenantId?: string;

  /**
   * ID of the Agentic App Blueprint that backs the agentic app. Defaults to the
   * app client ID resolved from credentials/configuration.
   */
  readonly agenticAppBlueprintId?: string;
};

/**
 * App initialization options.
 */
export type AppOptions<TPlugin extends IPlugin> = {
  /**
   * client id - Your application's client identifier
   * Uses environment variable CLIENT_ID if not explicitly provided
   */
  readonly clientId?: string;

  /**
   * client secret - Your application's secret to be able to send messages
   * as your bot.
   * Uses environment variable CLIENT_SECRET if not explicitly provided
   * If not available, uses ManagedIdentity to authenticate
   *
   * File downloads never send it, or a token issued for it, to SharePoint.
   * SharePoint doesn't support tokens issued for a client secret for file
   * downloads. Inline images are read with the bot's usual Bot API
   * token. To download files users share in personal chats, also set
   * `clientCertificatePath`, `clientCertificateBase64`,
   * `managedIdentityClientId` or `token`.
   */
  readonly clientSecret?: string;

  /**
   * client certificate path - Path to a PEM or PFX (PKCS#12) file holding your
   * application's certificate and its private key. The format is read from the
   * content.
   * Uses environment variable CLIENT_CERTIFICATE_PATH if not explicitly provided
   *
   * Only used for the SharePoint tokens the file download helpers send, and
   * only when `managedIdentityClientId` isn't set. It isn't used for the bot's
   * other tokens, including the ones `getAppToken` returns.
   */
  readonly clientCertificatePath?: string;

  /**
   * client certificate base64 - Your application's certificate and its private
   * key as a base64-encoded PFX (PKCS#12), for example from a Key Vault
   * reference. Used like `clientCertificatePath`, which wins when both are set.
   * Uses environment variable CLIENT_CERTIFICATE_BASE64 if not explicitly provided
   */
  readonly clientCertificateBase64?: string;

  /**
   * client certificate password - Password for an encrypted PEM private key or
   * a PFX.
   * Uses environment variable CLIENT_CERTIFICATE_PASSWORD if not explicitly provided
   */
  readonly clientCertificatePassword?: string;

  /**
   * Send the certificate chain (x5c) with each token request, for apps that use
   * subject name and issuer authentication. Defaults to false.
   * Uses environment variable SEND_X5C (`true` or `false`) if not explicitly provided
   */
  readonly sendX5C?: boolean;

  /**
   * Application ID URI from the Azure portal. Used for user authentication.
   * Matches webApplicationInfo.resource in the app manifest.
   */
  readonly applicationIdUri?: string;

  /**
   * tenantId - The tenantId where your app is registered
   * Uses environment variable TENANT_ID if not explicitly provided
   * If your app has MultiTenant auth enabled (this value should not be provided).
   * (Note: That MultiTenant auth has been deprecated, so only legacy apps will have this
   * value enabled)
   */
  readonly tenantId?: string;

  /**
   * An override to perform token fetching yourself, instead of letting the SDK
   * acquire tokens from `clientSecret` or a managed identity.
   *
   * Pass a function — `(scope, tenantId?) => string` — if the app only ever
   * authenticates as itself, or an object implementing `ITokenProvider` if it
   * also acts with an AgenticIdentity.
   *
   * The file download helpers also use it for SharePoint tokens, unless
   * `managedIdentityClientId` or a certificate is set. SharePoint doesn't
   * support tokens issued for a client secret for file downloads, so those must come from a certificate or
   * federated identity credential, for the scope and tenant passed in.
   *
   * It must return a token for the scope it's given, because the SDK sends
   * that token to the scope's host.
   */
  readonly token?: TokenProvider;

  /**
   * managed identity client id - A managed identity client id.
   * Uses environment variable MANAGED_IDENTITY_CLIENT_ID if not explicitly provided
   * If:
   *   - Same as client id, uses User Managed Identity for auth
   *   - "system", uses System Managed Identity in a Federated Identity Credentials
   *   - Different from client id or system, uses UMI in a Federated Identity Credentials
   *
   * The file download helpers also use it for SharePoint tokens, even when
   * `clientSecret` is set. They use it ahead of a certificate and `token`, so
   * when it's set, those aren't used for file downloads.
   */
  managedIdentityClientId?: 'system' | (string & {});

  /**
   * http client or client options used to make api requests
   */
  readonly client?: HttpClient | HttpClientOptions | (() => HttpClient);

  /**
   * logger instance to use
   */
  readonly logger?: ILogger;

  /**
   * storage instance to use
   *
   * @deprecated Configure `state.storage` for turn state. Applications that
   * need general persistence should own and use their storage provider directly.
   */
  readonly storage?: IStorage;

  /**
   * Enables per-turn conversation and user state.
   *
   * Pass `true` to use the app storage with the default key prefix, or provide
   * options to configure dedicated storage and a custom key prefix. State is
   * disabled when omitted or `false`. Registering an OAuth flow automatically
   * enables state with process-local `LocalStorage` when this option is omitted.
   * Configure shared `state.storage` before running registered OAuth flows on
   * multiple instances. Explicit `false` keeps state disabled and uses
   * process-local OAuth lifecycle tracking instead.
   */
  readonly state?: boolean | StateOptions;

  /**
   * plugins to extend the apps functionality
   */
  readonly plugins?: Array<TPlugin>;

  /**
   * HTTP server adapter for handling bot requests. Ignored when
   * {@link socketMode} is enabled because Socket Mode has no HTTP transport.
   */
  readonly httpServerAdapter?: IHttpServerAdapter;

    /**
     * **Experimental.** Receive inbound activities over Socket Mode — a Teams
     * backend service-negotiated outbound WebSocket — instead of an
     * HTTP messaging endpoint, so the bot needs no public URL or dev tunnel.
     *
     * Pass `true` for all defaults, or an object to configure it. A single bot
     * opens one connection per geo (`amer`, `emea`, `apac`) by default. Socket
     * Mode starts no HTTP listener or public endpoint; tabs, remote functions,
     * OAuth callbacks, and other browser routes are unavailable. A supplied
     * `httpServerAdapter` is unused.
     *
     * Cannot be combined with the deprecated `HttpPlugin`. Observe the socket via
     * {@link App.socketMode}.
     * WebSocket is only recommended for use when developing agents.
     * Socket Mode is currently only available for new bots.
     *
     * @experimental This API is in preview and may change in the future.
     */
    readonly socketMode?: boolean | SocketModeOptions;

  /**
   * Legacy app-wide OAuth settings.
   *
   * @deprecated Register connections with `app.addOAuthFlow(...)`. This option
   * remains supported for existing context OAuth helpers.
   */
  readonly oauth?: OAuthSettings;

  /**
   * OAuth connections to register when the app is created.
   *
   * Connection names are matched case-insensitively and must be non-empty and
   * unique. Retrieve a declaratively registered flow with
   * `app.getOAuthFlow(connectionName)` to configure lifecycle callbacks.
   * Every connection must be listed. This option cannot be combined
   * with `oauth.defaultConnectionName`. Deprecated `ctx.signin()` and
   * `ctx.signout()` calls must name a connection when flows are registered.
   * Declaring any flow enables turn state with process-local `LocalStorage` when
   * `state` is omitted. Configure shared `state.storage` before running multiple
   * instances so pending sign-in attribution and token-exchange deduplication
   * remain available across requests. Set `state: false` to use process-local
   * OAuth lifecycle tracking instead.
   */
  readonly oauthFlows?: ReadonlyArray<string>;

  /**
   * Activity options.
   */
  readonly activity?: AppActivityOptions;

  /**
   * Dangerously allow incoming HTTP requests without Teams service token validation.
   * Uses environment variable DANGEROUSLY_ALLOW_UNAUTHENTICATED_REQUESTS if not explicitly provided.
   */
  readonly dangerouslyAllowUnauthenticatedRequests?: boolean;

  /**
   * @deprecated Use dangerouslyAllowUnauthenticatedRequests instead.
   */
  readonly skipAuth?: boolean;

  /**
   * URL path for the Teams messaging endpoint
   * @default '/api/messages'
   */
  readonly messagingEndpoint?: `/${string}`;

  /**
   * Base Service URL for BotBackend
   * Uses environment variable SERVICE_URL  if not provided
   * and defaults to https://smba.trafficmanager.net/teams
   */
  readonly serviceUrl?: string;

  /**
   * API client settings used for overriding (e.g. oauthUrl).
   * Cloud, tokenProvider, and agenticIdentity are managed internally.
   */
  readonly apiClientSettings?: Pick<ApiClientSettings, 'oauthUrl'>;

  /**
   * Cloud environment for sovereign cloud support.
   * Accepts a CloudEnvironment object or uses CLOUD environment variable.
   * Valid env var values: "Public", "USGov", "USGovDoD", "China".
   * Defaults to PUBLIC (commercial cloud).
   */
  readonly cloud?: CloudEnvironment;

  /**
   * Telemetry settings.
   */
  readonly telemetry?: AppTelemetryOptions;
};

/**
 * Telemetry settings applied across every flow the SDK owns.
 */
export type AppTelemetryOptions = {
  /**
   * Configures the Agent365 baggage the SDK derives from inbound activities.
   *
   * Identifier-only baggage (tenant, conversation, channel, agent, and caller
   * ids) is populated by default; personal-data fields require an explicit
   * `include` entry. Pass `false` to disable the bridge entirely.
   *
   * This covers only the inbound flow. Proactive work should open its own scope
   * with `createAgent365Scope`, which takes the same options.
   */
  readonly agent365?: IAgent365BaggageOptions | false;
};

/**
 * Options controlling inbound activity normalization and replies.
 */
export type AppActivityOptions = {
  /**
   * Mention normalization options.
   */
  readonly mentions?: {
    /**
     * Automatically remove `<at>...</at>` mention
     * from inbound activity `text`
     */
    readonly stripText?: boolean | StripMentionsTextOptions;
  };

  /**
   * How the activity context's `reply` places and quotes its response. See {@link ReplyMode}.
   * A `replyMode` passed to a single `reply` call overrides this setting.
   * `quote` quotes the inbound message and matches the reply to the level of that message.
   * Streams don't read this setting; choose a stream's placement with `ctx.stream.create({ placement })`.
   * @default 'combined'
   *
   * @experimental This API is in preview and may change in the future. Diagnostic: ExperimentalTeamsThreading
   */
  readonly replyMode?: ReplyMode;
};
