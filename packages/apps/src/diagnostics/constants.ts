/**
 * @internal
 * Private span names used by Teams apps diagnostics instrumentation.
 */
export const APP_SPAN_NAMES = {
  activityProcess: 'microsoft.teams.activity.process',
  handler: 'microsoft.teams.handler',
  oauth: 'microsoft.teams.oauth',
  stateLoad: 'microsoft.teams.state.load',
  stateSave: 'microsoft.teams.state.save',
  stateDelete: 'microsoft.teams.state.delete',
  authOutbound: 'microsoft.teams.auth.outbound',
  filesDownload: 'microsoft.teams.files.download',
} as const;

/**
 * @internal
 * Private metric names used by Teams apps diagnostics instrumentation.
 */
export const APP_METRIC_NAMES = {
  activitiesReceived: 'microsoft.teams.activities.received',
  activityProcessDuration: 'microsoft.teams.activity.process.duration',
  handlerDispatched: 'microsoft.teams.handler.dispatched',
  handlerDuration: 'microsoft.teams.handler.duration',
  handlerFailures: 'microsoft.teams.handler.failures',
  handlerUnmatched: 'microsoft.teams.handler.unmatched',
  oauthOperations: 'microsoft.teams.oauth.operations',
  oauthOperationDuration: 'microsoft.teams.oauth.operation.duration',
  oauthErrors: 'microsoft.teams.oauth.errors',
  authCredentials: 'microsoft.teams.auth.credentials',
  appTokenClientSecretSharePoint: 'microsoft.teams.auth.app_token.client_secret_sharepoint',
  filesDownloadRequests: 'microsoft.teams.files.download.requests',
} as const;

/**
 * @internal
 * Private attribute names used by Teams apps diagnostics instrumentation.
 */
export const APP_ATTRIBUTE_NAMES = {
  activityType: 'activity.type',
  activityId: 'activity.id',
  conversationId: 'conversation.id',
  channelId: 'channel.id',
  botId: 'bot.id',
  serviceUrl: 'service.url',
  handlerType: 'handler.type',
  handlerDispatch: 'handler.dispatch',
  invokeName: 'invoke.name',
  oauthConnection: 'oauth.connection',
  oauthOperation: 'oauth.operation',
  oauthResult: 'oauth.result',
  invokeResponseStatus: 'invoke.response.status',
  oauthCallbackInvoked: 'oauth.callback.invoked',
  oauthErrorType: 'oauth.error.type',
  oauthFailureCode: 'oauth.failure.code',
  authFlow: 'auth.flow',
  authScope: 'auth.scope',
  authCredentialUse: 'auth.credential.use',
  authCredentialKind: 'auth.credential.kind',
  authCertificateSource: 'auth.certificate.source',
  authTenantSource: 'auth.tenant.source',
  authTokenResult: 'auth.token.result',
  authErrorCode: 'auth.error.code',
  filesDownloadToken: 'files.download.token',
  filesDownloadNoTokenReason: 'files.download.no_token_reason',
  filesDownloadUrlPreAuthorized: 'files.download.url.pre_authorized',
  filesDownloadUrlExpired: 'files.download.url.expired',
  filesDownloadStopped: 'files.download.stopped',
  filesDownloadErrorReason: 'files.download.error_reason',
  filesDownloadErrorCode: 'files.download.error_code',
  /**
   * On an agentic user's turn: on the span, which read produced the result; on the counter, which read the request was.
   * One of `link`, `content_url`, or `fallback` after a failed link read.
   * Not set on other reads.
   */
  filesDownloadRoute: 'files.download.route',
  /**
   * The link read's status, when a failed link read fell back to the file's contentUrl.
   * On the span only.
   */
  filesDownloadLinkStatus: 'files.download.link_status',
  httpResponseStatusCode: 'http.response.status_code',
} as const;

/**
 * @internal
 * Private handler dispatch category values used by Teams apps diagnostics instrumentation.
 */
export const APP_HANDLER_DISPATCH = {
  type: 'type',
  invoke: 'invoke',
  catchall: 'catchall',
} as const;

/**
 * @internal
 * Private OAuth operation values used by Teams apps diagnostics instrumentation.
 */
export const APP_OAUTH_OPERATION = {
  tokenExchange: 'token_exchange',
  verifyState: 'verify_state',
  signinFailure: 'signin_failure',
  signIn: 'signin',
  signOut: 'signout',
  getToken: 'get_token',
  connectionStatus: 'connection_status',
} as const;

/**
 * @internal
 * Private OAuth result values used by Teams apps diagnostics instrumentation.
 */
export const APP_OAUTH_RESULT = {
  cached: 'token_cached',
  cardSent: 'signin_card_sent',
  hit: 'token_found',
  miss: 'token_not_found',
  success: 'operation_succeeded',
  failure: 'operation_failed',
  duplicate: 'request_deduplicated',
  noToken: 'connection_not_matched',
  notified: 'failure_callback_notified',
} as const;

/**
 * @internal
 * Private OAuth error type values used by Teams apps diagnostics instrumentation.
 */
export const APP_OAUTH_ERROR_TYPE = {
  httpError: 'http_error',
  exception: 'exception',
} as const;

/**
 * @internal
 * Private auth flow values used by Teams apps diagnostics instrumentation.
 */
export const APP_AUTH_FLOW = {
  appOnly: 'app_only',
} as const;

/**
 * @internal
 * What a credential is used for: the bot's tokens, or the SharePoint tokens the file helpers send.
 */
export const APP_AUTH_CREDENTIAL_USE = {
  main: 'main',
  sharePoint: 'sharepoint',
} as const;

/**
 * @internal
 * The kinds of credential. `none` means there isn't one.
 */
export const APP_AUTH_CREDENTIAL_KIND = {
  clientSecret: 'client_secret',
  certificate: 'certificate',
  federatedIdentity: 'federated_identity',
  managedIdentity: 'managed_identity',
  tokenFunction: 'token_function',
  /** An agentic app instance's own token, from the agentic app token exchange. */
  agenticApp: 'agentic_app',
  none: 'none',
} as const;

/** @internal */
export type AppAuthCredentialKind = (typeof APP_AUTH_CREDENTIAL_KIND)[keyof typeof APP_AUTH_CREDENTIAL_KIND];

/**
 * @internal
 * Where a certificate comes from: a PEM or PFX file, or a base64-encoded PFX.
 */
export const APP_AUTH_CERTIFICATE_SOURCE = {
  pem: 'pem',
  pfx: 'pfx',
  base64: 'base64',
} as const;

/**
 * @internal
 * Whether a token request got a token, got none without an error, or failed.
 */
export const APP_AUTH_TOKEN_RESULT = {
  acquired: 'acquired',
  none: 'none',
  failed: 'failed',
} as const;

/**
 * @internal
 * Where the tenant for a SharePoint token came from.
 */
export const APP_AUTH_TENANT_SOURCE = {
  attachment: 'attachment',
  conversation: 'conversation',
} as const;

/**
 * @internal
 * Whether a file download request was sent with a token.
 */
export const APP_FILES_DOWNLOAD_TOKEN = {
  sent: 'sent',
  notSent: 'not_sent',
} as const;

/**
 * @internal
 * Why a file download had no SharePoint token.
 */
export const APP_FILES_DOWNLOAD_NO_TOKEN_REASON = {
  noCredential: 'no_credential',
  credentialFailed: 'credential_failed',
  clientSecretToken: 'client_secret_token',
  unexpectedActivity: 'unexpected_activity',
} as const;

/**
 * @internal
 * Why a sent file download request failed. `cancelled` and `network` are a download URL or Graph request that got no response: `cancelled` when the caller aborted it, `network` otherwise.
 */
export const APP_FILES_DOWNLOAD_ERROR_REASON = {
  expired: 'expired',
  refused: 'refused',
  notFound: 'not_found',
  throttled: 'throttled',
  failed: 'failed',
  cancelled: 'cancelled',
  network: 'network',
} as const;

/**
 * @internal
 * Which read produced an agentic user's file: its sharing link, its contentUrl, or its contentUrl after a failed link read.
 */
export const APP_FILES_DOWNLOAD_ROUTE = {
  link: 'link',
  contentUrl: 'content_url',
  fallback: 'fallback',
} as const;

/** @internal */
export type AppFilesDownloadRoute = (typeof APP_FILES_DOWNLOAD_ROUTE)[keyof typeof APP_FILES_DOWNLOAD_ROUTE];

/**
 * @internal
 * Whether a refused download URL had expired, read from the URL's expiry. A string, because `unknown` isn't a boolean.
 */
export const APP_FILES_DOWNLOAD_URL_EXPIRED = {
  expired: 'true',
  fresh: 'false',
  unknown: 'unknown',
} as const;

/**
 * @internal
 * OAuth connection value used for operations spanning every connection.
 */
export const APP_OAUTH_ALL_CONNECTIONS = 'all';
