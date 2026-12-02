import { ConversationType } from '@microsoft/teams.api';

/**
 * Base class for the diagnosable failures on the inbound-file path: an expired URL, a download with no SharePoint token, a download URL that isn't on SharePoint or OneDrive, an unsupported scope, a missing Graph credential, a refused read, and an inline image that was refused or could not be converted.
 *
 * Lets a caller catch those with one `instanceof` check, so a new one can be added without callers changing. A transport or service failure, such as a Graph 5xx, is not one of these. A network failure surfaces as the HTTP client's own error. A personal file's download URL request that got another status that isn't a success throws {@link FileDownloadError}, which extends `Error` rather than this class. A read through Graph or an inline image's response with another status surfaces as a plain `Error`.
 */
export class FileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FileError';
  }
}

/**
 * The identity a file fetch was attempted as. Reported on {@link FileCredentialError} and {@link FileAccessError} so a failure names who was refused, not merely that something was.
 */
export type FileActor = 'app' | 'agenticUser';

/**
 * Raised when an inbound file's short-lived download URL has expired and can no longer fetch bytes.
 *
 * A personal file's short-lived download URL is valid only briefly, and a fetch after it lapses gets a `401` or `403`. After a `401` or `403`, the SDK reads the URL's expiry. When no SharePoint token was sent, this is thrown unless the expiry is known not to have passed. When a token was sent, this is thrown only when the expiry has passed. Otherwise {@link FileAccessError} is thrown. A handler that downloads once (and does not keep the handle) should not hit this. A download that couldn't get a SharePoint token for a URL that needs one throws {@link FileSharePointTokenError} instead, without sending a request. `reason` distinguishes the two cases:
 * - `firstFetch`: the first fetch was refused, so no bytes were retrieved. There is no recovery: the SDK does not retry with another identity or fall back to Graph with an app identity. The file has to be sent again.
 * - `reread`: edge case. An earlier download succeeded, then a later re-fetch through the same handle lapsed. Avoid it by calling `download()` once and reusing the returned `DownloadedFile` rather than re-reading the handle.
 */
export class FileUrlExpiredError extends FileError {
  /** Lets callers branch without string-matching the message.
   * `firstFetch`: no bytes were ever fetched. `reread`: the uncommon case, a previously successful handle re-fetched too late. */
  readonly reason: 'firstFetch' | 'reread';

  constructor(reason: 'firstFetch' | 'reread', message?: string) {
    super(
      message ??
        (reason === 'firstFetch'
          ? 'file download URL expired before any bytes were fetched. The URL is short-lived and cannot be renewed, so the file has to be sent again. Download on arrival rather than holding the handle.'
          : 'file download URL expired before a repeat read; reuse a single DownloadedFile from one download() call instead of re-reading the handle')
    );
    this.name = 'FileUrlExpiredError';
    this.reason = reason;
  }
}

/**
 * Why a file download had no SharePoint token. See {@link FileSharePointTokenError}.
 * - `noCredential`: the bot has no credential for file downloads. SharePoint doesn't support tokens issued for a client secret for file downloads, so the bot needs a certificate, a federated identity credential or a managed identity.
 * - `agenticIdentity`: the turn is from an agentic identity, which never uses the bot's SharePoint token, so only pre-authorized URLs can be read.
 * - `credentialFailed`: the token request failed or returned no token. The failure, when there was one, is the error's `cause`. Common causes, though not the only ones: the bot's app has no service principal in the file's tenant, or its certificate, federated identity credential or managed identity is missing, expired or doesn't match.
 * - `noTenant`: neither the file attachment nor the conversation has a tenant ID, so no token was requested.
 * - `clientSecretToken`: the `token` function returned a token issued for a client secret, so it isn't sent. SharePoint doesn't support tokens issued for a client secret for file downloads. Configure a certificate, a federated identity credential or a managed identity, and file downloads use it instead of the `token` function.
 */
export type FileSharePointTokenReason = 'noCredential' | 'agenticIdentity' | 'credentialFailed' | 'noTenant' | 'clientSecretToken';

/**
 * Raised when a file download couldn't get a SharePoint token and its download URL isn't pre-authorized. No request is sent.
 *
 * Only pre-authorized download URLs are fetched without a token. Any other download URL needs one, so sending the file again won't help. Fix the cause in `reason` instead.
 */
export class FileSharePointTokenError extends FileError {
  /** Lets callers branch without string-matching the message. See {@link FileSharePointTokenReason}. */
  readonly reason: FileSharePointTokenReason;

  /**
   * @param reason why the download had no SharePoint token.
   * @param cause the token request's failure, when there was one.
   */
  constructor(reason: FileSharePointTokenReason, cause?: unknown) {
    super(sharePointTokenMessage(reason));
    this.name = 'FileSharePointTokenError';
    this.reason = reason;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

/**
 * Why a sent download request failed. See {@link FileDownloadError}.
 * - `notFound`: `404`. The file may have been deleted or moved.
 * - `throttled`: `429`, or `503` with a `Retry-After` header. `retryAfter` holds the header's value when it was given.
 * - `failed`: any other status that isn't a success.
 */
export type FileDownloadReason = 'notFound' | 'throttled' | 'failed';

/** The optional details of a {@link FileDownloadError}. */
export type FileDownloadErrorOptions = {
  /** The service's error code, from a JSON error body's `error.code`. */
  errorCode?: string;
  /** The `Retry-After` header's value, either seconds or an HTTP date. */
  retryAfter?: string;
};

/**
 * Raised when a personal file's download URL request was sent and got a status that isn't a success, other than a `401` or `403`. A `401` or `403` throws {@link FileUrlExpiredError} for an expired download URL, or {@link FileAccessError}.
 *
 * A transport or service failure, so it extends `Error`, not {@link FileError}. Network failures aren't wrapped. They surface as the HTTP client's own error.
 */
export class FileDownloadError extends Error {
  /** Lets callers branch without string-matching the message. See {@link FileDownloadReason}. */
  readonly reason: FileDownloadReason;
  /** The response's HTTP status. */
  readonly status: number;
  /** The service's error code, from a JSON error body's `error.code`, when it had one. */
  readonly errorCode?: string;
  /** The `Retry-After` header's value, either seconds or an HTTP date, when it was given. */
  readonly retryAfter?: string;

  constructor(reason: FileDownloadReason, status: number, options: FileDownloadErrorOptions = {}) {
    super(downloadMessage(reason, status, options));
    this.name = 'FileDownloadError';
    this.reason = reason;
    this.status = status;
    this.errorCode = options.errorCode;
    this.retryAfter = options.retryAfter;
  }
}

/**
 * Raised when file bytes are requested for a conversation scope whose download path is not implemented.
 *
 * On a bot's turn, `personal` (1:1) files download from their `downloadUrl`. On an agentic user's turn, files download through Graph in `personal`, `groupChat` and `channel`. Everything else throws.
 */
export class FileScopeNotSupportedError extends FileError {
  /** The conversation scope that is not yet fetchable. */
  readonly scope: ConversationType;

  constructor(scope: ConversationType, message?: string) {
    super(message ?? `downloading files from '${scope}' conversations is not supported via SDK at this time`);
    this.name = 'FileScopeNotSupportedError';
    this.scope = scope;
  }
}

/**
 * Raised when no credential was available for the Graph call. Detectable before any HTTP request.
 *
 * Distinct from {@link FileUrlExpiredError}, which means a pre-authorized URL lapsed and cannot be renewed. This means the Graph route was ruled out before the request, because no usable credential was available: either a token could not be acquired, or the one acquired carries no file-capable permission.
 */
export class FileCredentialError extends FileError {
  /** The identity the fetch was attempted as, when one was selected. Absent when the failure preceded credential selection. */
  readonly actor?: FileActor;
  /**
   * What went wrong while acquiring the token, when the attempt failed rather than simply returning nothing.
   *
   * An acquisition that threw and an identity with no permissions both arrive here as "no token", but the fixes differ: one is a transient or configuration fault, the other is a consent problem. Local to this process; contrast {@link FileAccessError.details}, which is the service's own words.
   */
  readonly cause?: string;

  constructor(actor?: FileActor, cause?: string) {
    const base = `cannot fetch file bytes through Graph: ${noCredentialGuidance(actor)}`;
    super(cause ? `${base} (${cause})` : base);
    this.name = 'FileCredentialError';
    this.actor = actor;
    this.cause = cause;
  }
}

/** The optional details of a {@link FileAccessError}. */
export type FileAccessErrorOptions = {
  /** The service's error code, from a JSON error body's `error.code`. */
  errorCode?: string;
  /**
   * Where the request was refused. `graph`, the default, for a read through Graph. `downloadUrl` for a personal file's download URL that was refused rather than expired.
   */
  route?: 'graph' | 'downloadUrl';
  /**
   * For the `downloadUrl` route, what the URL's expiry said. `fresh`, the default, when it hasn't passed. `unknown` when it couldn't be read.
   */
  urlExpiry?: 'fresh' | 'unknown';
};

/**
 * Raised when the identity used was refused by the storage service.
 *
 * Distinct from {@link FileUrlExpiredError}, which means a download URL lapsed and cannot be renewed. This means the request was refused by the service after it was made: a read through Graph, or a personal file's download URL that was refused rather than expired, read as the app. For the download URL, sending the file again likely won't help.
 */
export class FileAccessError extends FileError {
  /** Lets callers branch without string-matching the message. `401` means the token itself was rejected; `403` means the identity lacks the grant, and the two have different remedies. */
  readonly status: number;
  /** The identity the fetch was attempted as, when one was selected. Absent when the failure preceded credential selection. */
  readonly actor?: FileActor;
  /**
   * What the storage service itself said, verbatim and truncated, when it said anything.
   *
   * A `403` covers an unconsented scope, a file the identity was never granted, and a drive item that does not exist, which are indistinguishable on the wire: Graph answers all three with `403`, because telling an unauthorized caller whether a resource exists would disclose it. That collapse is right for branching and wrong for diagnosis, so the original text is kept here rather than discarded.
   */
  readonly details?: string;
  /** The service's error code, from a JSON error body's `error.code`, when it was captured. */
  readonly errorCode?: string;

  constructor(status: number, actor?: FileActor, details?: string, options: FileAccessErrorOptions = {}) {
    const base = options.route === 'downloadUrl'
      ? downloadUrlAccessMessage(status, actor, options.errorCode, options.urlExpiry)
      : `cannot fetch file bytes through Graph: ${accessGuidance(status, actor)}`;
    super(details ? `${base} (service said: ${details})` : base);
    this.name = 'FileAccessError';
    this.status = status;
    this.actor = actor;
    this.details = details;
    this.errorCode = options.errorCode;
  }
}

/**
 * Raised when the Teams service could not convert an inline image for download, answering `415`.
 *
 * The same image sent as a file attachment downloads normally.
 */
export class InlineImageTransformationError extends FileError {
  /** The HTTP status, `415`. */
  readonly status: number;
  /** The service's error code, such as `TransformationFailed`, when the response carried one. */
  readonly code?: string;
  /** The service's message, verbatim and truncated, when present. */
  readonly details?: string;
  /** The identity the fetch was attempted as. */
  readonly actor?: FileActor;

  constructor(status: number, actor?: FileActor, details?: string, code?: string) {
    const reason = code ? `status ${status}, code ${code}` : `status ${status}`;
    const base = `cannot download inline image: the Teams service could not convert it for download (${reason}). Some image formats, such as BMP and AVIF, cannot be converted by the Teams service, so Teams shows a placeholder, and they cannot be downloaded. Ask the user to send the image as a file attachment instead`;
    super(details ? `${base} (service said: ${details})` : base);
    this.name = 'InlineImageTransformationError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.actor = actor;
  }
}

/**
 * Raised when the Bot API refused the token presented for an inline image, answering `401` or `403`.
 *
 * Inline images are read with the same Bot API token the app uses to reply in that conversation (an agentic user token for agentic identities), not Graph, so this is distinct from {@link FileAccessError}.
 */
export class InlineImageAccessError extends FileError {
  /** `401` means the token itself was rejected; `403` means the identity is not allowed to read the image. */
  readonly status: number;
  /** The identity the fetch was attempted as. */
  readonly actor?: FileActor;
  /** The service's message, verbatim and truncated, when present. */
  readonly details?: string;

  constructor(status: number, actor?: FileActor, details?: string) {
    const base = `cannot download inline image: ${inlineAccessGuidance(status, actor)}`;
    super(details ? `${base} (service said: ${details})` : base);
    this.name = 'InlineImageAccessError';
    this.status = status;
    this.actor = actor;
    this.details = details;
  }
}

/** Say what an inline image refusal means, which depends on the status: a rejected token and a denied identity have different remedies. */
function inlineAccessGuidance(status: number, actor?: FileActor): string {
  const as = actor ? describeActor(actor) : 'the identity used';

  switch (status) {
    case 401:
      return `the Bot API token presented for ${as} was rejected (status 401). It may have expired, or been issued for the wrong audience or tenant`;
    case 403:
      return `access was denied for ${as} (status 403). The identity is not allowed to read the image`;
    default:
      return `the Bot API token presented for ${as} was rejected with status ${status}`;
  }
}

/**
 * Names the identity in prose. Exhaustive on purpose: a new {@link FileActor} must fail the build here rather than silently inherit the app's wording, which would send that identity's failures to the wrong remedy.
 */
function describeActor(actor: FileActor): string {
  switch (actor) {
    case 'agenticUser':
      return 'the agentic user';
    case 'app':
      return 'the app';
  }
}

/** Where to go to fix a missing credential, which differs per identity. Exhaustive for the same reason. */
function noCredentialGuidance(actor?: FileActor): string {
  switch (actor) {
    case 'agenticUser':
      // Linked rather than described because the agent permission model is still moving, and stale instructions in an error message are worse than none.
      return 'the agentic user has no usable Graph permissions. An agent identity gets Graph scopes from its blueprint\'s inheritable permissions or from a direct grant, and an administrator must consent to them. See https://learn.microsoft.com/entra/agent-id/concept-inheritable-permissions';
    case 'app':
      // Graph file reads happen as the agentic user. Granting the app file permissions would make this succeed, which is why the message says it may be used rather than that it cannot.
      return 'the app has no usable Graph credential for this file. Graph file retrieval is supported for Agentic Users, which read as their own identity; an app identity and/or user-delegated permissions may be used but are not supported via the SDK at this time';
    default:
      // No identity was selected, so neither remedy above applies and naming one would send the reader somewhere wrong.
      return 'no Graph credential was available, and no identity had been selected when the attempt was made';
  }
}

/** What a refusal means, which depends on the status: a rejected token and an insufficient grant have different remedies. */
function accessGuidance(status: number, actor?: FileActor): string {
  const as = actor ? describeActor(actor) : 'the identity used';

  if (status === 401) {
    return `the token presented for ${as} was rejected. It may have expired, or been issued for the wrong audience or tenant`;
  }

  if (status === 403) {
    return `access was denied for ${as}. The required scope may not be consented, the file may never have been shared with that identity, or the drive item may not exist`;
  }

  return `the request for ${as} was refused with status ${status}`;
}

/**
 * What a refusal of a download URL that wasn't read as expired means. Never the URL or the response body: telemetry records this message on the download span.
 */
function downloadUrlAccessMessage(status: number, actor?: FileActor, errorCode?: string, urlExpiry?: 'fresh' | 'unknown'): string {
  const as = actor ? describeActor(actor) : 'the identity used';
  const answer = errorCode ? `status ${status}, code ${errorCode}` : `status ${status}`;
  const why = urlExpiry === 'unknown'
    ? 'The download URL\'s expiry couldn\'t be read, so it isn\'t known to have expired. If the file wasn\'t sent recently, it may have to be sent again.'
    : 'The download URL hasn\'t expired, so sending the file again likely won\'t help.';
  return `cannot download file: SharePoint refused the request for ${as} (${answer}). ${why}`;
}

/**
 * Says why a download had no SharePoint token and what to fix. Exhaustive for the same reason as {@link describeActor}.
 *
 * Never the URL, the tenant or a token: telemetry records this message on the download span.
 */
function sharePointTokenMessage(reason: FileSharePointTokenReason): string {
  switch (reason) {
    case 'noCredential':
      return 'cannot download file: the bot has no credential for file downloads, and only pre-authorized download URLs are fetched without a SharePoint token, so no request was sent. SharePoint doesn\'t support tokens issued for a client secret for file downloads. Configure a certificate, a federated identity credential or a managed identity for the bot.';
    case 'agenticIdentity':
      return 'cannot download file: this turn is from an agentic identity, which never sends the bot\'s SharePoint token, and only pre-authorized download URLs are fetched without one, so no request was sent.';
    case 'credentialFailed':
      return 'cannot download file: the bot couldn\'t get a SharePoint token, and only pre-authorized download URLs are fetched without one, so no request was sent. The error\'s `cause` has the reason. Common causes: the bot\'s app has no service principal in the file\'s tenant, or its certificate, federated identity credential or managed identity is missing, expired or doesn\'t match.';
    case 'noTenant':
      return 'cannot download file: neither the file attachment nor the conversation has a tenant ID, so the bot couldn\'t request a SharePoint token, and only pre-authorized download URLs are fetched without one. No request was sent.';
    case 'clientSecretToken':
      return 'cannot download file: the token function returned a SharePoint token issued for a client secret, which SharePoint doesn\'t support for file downloads, and only pre-authorized download URLs are fetched without a SharePoint token, so no request was sent. Configure a certificate, a federated identity credential or a managed identity for the bot. File downloads then use it instead of the token function.';
  }
}

/**
 * Says what a failed download request means. Exhaustive for the same reason as {@link describeActor}.
 *
 * Never the URL or the response body: telemetry records this message on the download span.
 */
function downloadMessage(reason: FileDownloadReason, status: number, options: FileDownloadErrorOptions): string {
  const { errorCode, retryAfter } = options;
  const answer = errorCode ? `status ${status}, code ${errorCode}` : `status ${status}`;
  const prefix = 'cannot download file';

  switch (reason) {
    case 'notFound':
      return `${prefix}: the file wasn't found (${answer}). It may have been deleted or moved.`;
    case 'throttled':
      return `${prefix}: the request was throttled (${answer}). ${retryAfterGuidance(retryAfter)}`;
    case 'failed':
      return `${prefix}: the request failed (${answer}).`;
  }
}

/** When to retry a throttled download, from its `Retry-After` value: seconds or an HTTP date. */
function retryAfterGuidance(retryAfter?: string): string {
  if (!retryAfter) {
    return 'Retry later.';
  }

  return /^\d+$/.test(retryAfter) ? `Retry after ${retryAfter} seconds.` : `Retry after ${retryAfter}.`;
}
