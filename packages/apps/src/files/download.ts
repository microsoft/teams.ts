import { Readable } from 'stream';

import { context, createContextKey, SpanKind, SpanStatusCode } from '@opentelemetry/api';
import type { Attributes, Span } from '@opentelemetry/api';
import { CanceledError } from 'axios';

import { ConversationType } from '@microsoft/teams.api';
import { Client as HttpClient, ILogger } from '@microsoft/teams.common';

import {
  APP_ATTRIBUTE_NAMES,
  APP_AUTH_CREDENTIAL_KIND,
  APP_AUTH_CREDENTIAL_USE,
  APP_AUTH_FLOW,
  APP_AUTH_TENANT_SOURCE,
  APP_AUTH_TOKEN_RESULT,
  APP_FILES_DOWNLOAD_ERROR_REASON,
  APP_FILES_DOWNLOAD_NO_TOKEN_REASON,
  APP_FILES_DOWNLOAD_ROUTE,
  APP_FILES_DOWNLOAD_TOKEN,
  APP_FILES_DOWNLOAD_URL_EXPIRED,
  APP_SPAN_NAMES,
  AppAuthCredentialKind,
  AppFilesDownloadRoute,
} from '../diagnostics/constants';
import {
  entraErrorCodeOf,
  getTeamsBotApplicationTracer,
  recordTeamsBotApplicationException,
  recordTeamsBotFilesDownloadRequest,
} from '../diagnostics/helpers';
import { isSharePointScope } from '../token-manager';

import { downloadUrlExpiry, PRE_AUTHORIZED_PARAM } from './download-url-expiry';
import {
  FileAccessError,
  FileActor,
  FileCredentialError,
  FileDownloadError,
  FileDownloadReason,
  FileScopeNotSupportedError,
  FileSharePointTokenError,
  FileSharePointTokenReason,
  FileUrlExpiredError,
  InlineImageAccessError,
  InlineImageTransformationError,
} from './errors';
import { buildDriveItemContentUrl, encodeSharingUrl } from './graph-share';
import { AttachmentStyle } from './types';

/**
 * The `Prefer` value sent on every Graph read on an agentic user's turn.
 * `redeemSharingLink` asks Graph to redeem a sharing link for the agentic user.
 * `useGraphUrl` asks Graph to keep the download on a Graph address rather than redirecting to SharePoint, where the tenant supports it.
 * Redeeming adds the agentic user to the file's access list.
 * Graph ignores either value where it does not apply.
 */
const AGENTIC_USER_GRAPH_PREFER = 'redeemSharingLink, useGraphUrl';

/** OpenTelemetry's key for suppressing tracing, the one `@opentelemetry/core`'s `suppressTracing` sets. */
const SUPPRESS_TRACING_KEY = createContextKey('OpenTelemetry SDK Context Key SUPPRESS_TRACING');

/** How much of an error body to keep. Enough for a Graph error envelope, small enough to never matter. */
const ERROR_BODY_LIMIT = 2048;

/** How long an error body is waited on. It only refines the error, so a host that sends the status and then stalls the body must not hold the failure back. */
const ERROR_BODY_TIMEOUT_MS = 5_000;

/**
 * Pull the human-readable part out of a Graph error envelope, falling back to the raw text.
 *
 * Graph replies `{ error: { code, message } }`, but a 401 can also come from the edge as HTML, so this must not assume JSON. Truncated because it lands in an exception message.
 */
function extractServiceError(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(raw);
    const error = parsed?.error;

    if (error?.code || error?.message) {
      return truncate([error.code, error.message].filter(Boolean).join(': '));
    }
  } catch {
    // Not JSON. The raw text is still better than nothing.
  }

  return truncate(raw);
}

/** The `error.code` from a JSON error envelope, or `undefined` when the body is not one. */
function extractServiceErrorCode(raw?: string): string | undefined {
  if (!raw) {
    return undefined;
  }

  try {
    const code = JSON.parse(raw)?.error?.code;
    return typeof code === 'string' && code.trim() ? code.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a response's content type is JSON, including `+json` types and SharePoint's `application/json;odata=…`. */
function isJsonContentType(contentType?: string): boolean {
  return !!contentType && /[/+]json\b/i.test(contentType);
}

function truncate(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, ' ').trim();

  if (!collapsed) {
    return undefined;
  }

  return collapsed.length > ERROR_BODY_LIMIT ? `${collapsed.slice(0, ERROR_BODY_LIMIT)}...` : collapsed;
}

/**
 * Read at most one byte past {@link ERROR_BODY_LIMIT} from an error body and decode it as UTF-8.
 *
 * The bound has to be applied while reading rather than to the result. Appending a whole chunk and checking its size afterwards lets a single large chunk decide the buffer, and the host returning the error is not one the SDK controls. The one byte past the limit is what leaves {@link truncate} able to tell a body that merely reached the limit from one that ran past it.
 */
async function readBoundedUtf8(chunks: AsyncIterable<Uint8Array>): Promise<string> {
  const kept: Uint8Array[] = [];
  let size = 0;

  for await (const chunk of chunks) {
    const remaining = ERROR_BODY_LIMIT + 1 - size;

    kept.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
    size += Math.min(chunk.length, remaining);

    if (size > ERROR_BODY_LIMIT) {
      break;
    }
  }

  return Buffer.concat(kept).toString('utf8');
}

/** Iterate a web stream's reader so {@link readBoundedUtf8} can stop early, which `Response.text()` gives no opportunity to do. */
async function* streamChunks(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Uint8Array> {
  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      return;
    }

    if (value) {
      yield value;
    }
  }
}

/**
 * Read an error body with {@link readBoundedUtf8}, giving up after {@link ERROR_BODY_TIMEOUT_MS}.
 *
 * `release` ends the read and frees the connection. It runs on the deadline and again once the read is over, since a body that ran past the limit or the deadline wasn't read to its end. Past the deadline the body is `undefined`, so the error is classified from the status alone.
 */
async function readErrorBodyWithin(chunks: AsyncIterable<Uint8Array>, release: () => void): Promise<string | undefined> {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    release();
  }, ERROR_BODY_TIMEOUT_MS);

  try {
    const text = await readBoundedUtf8(chunks);
    return timedOut ? undefined : truncate(text);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
    release();
  }
}

/**
 * Pluggable fetch used to retrieve file bytes. Injectable so tests can supply a real `Response` without hitting the network; when omitted the app's {@link HttpClient} is used instead.
 */
export type FileFetch = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> }
) => Promise<Response>;

/**
 * The minimal file description the download dispatcher needs to open a byte stream.
 */
export type FileFetchTarget = {
  /** Conversation scope. */
  scope: ConversationType;
  /** Short-lived download URL (personal scope), or on an agentic user's turn the file's sharing link. */
  downloadUrl?: string;
  /**
   * The tenant to acquire the SharePoint token for `downloadUrl` in, from the attachment. When absent, {@link SharePointCredential.conversationTenantId} is used.
   * On an agentic user's turn, a card that names a tenant is a bot's file card.
   */
  tenantId?: string;
  /**
   * Browsable URL to the item.
   * Required on an agentic user's turn: it's read through Graph when there's no sharing link, and after a link read that fails with 400, 403 or 404.
   */
  contentUrl?: string;
  /** MIME type reported by the incoming file, used as a fallback when the response omits one. */
  contentType?: string;
  /**
   * How the file was attached; see {@link AttachmentStyle}.
   * An `inlineImage` is read from `contentUrl` with the Bot API credential, in any scope.
   * Defaults to `file`.
   */
  attachmentStyle?: AttachmentStyle;
};

/**
 * Supplies a bearer token for Graph, and names the identity it belongs to.
 *
 * Resolved at fetch time rather than stored on the handle, so a handle stays inert. `undefined` means no credential is available, which surfaces as a {@link FileCredentialError} before any request is made.
 */
export type GraphCredential = {
  actor: FileActor;
  token: () => Promise<string | undefined>;
  /**
   * Graph host root, such as `https://graph.microsoft.com`, derived from the cloud's Graph scope. The API version is appended at the point of use.
   *
   * Carried alongside the token so a new code path cannot wire the token through and forget its destination.
   */
  baseUrlRoot?: string;
};

/**
 * The Bot API token for reading inline images, and the identity it belongs to.
 *
 * It is the turn's API client token, so an agentic identity reads as itself.
 * Resolved at fetch time, so a turn that never downloads an inline image never acquires one.
 */
export type BotApiCredential = {
  actor: FileActor;
  token: () => Promise<string | undefined>;
  /**
   * The activity's `serviceUrl`, the base the turn's replies are sent to.
   *
   * Carried with the token so the token is never sent without its allowed destination.
   * An inline image under a different URL is refused before the token is resolved.
   * When absent, every inline image is refused.
   */
  serviceUrl?: string;
};

/**
 * Supplies an app-only SharePoint token for a personal file's `downloadUrl`: the bot's, or an agentic app instance's own.
 *
 * Never built for an agentic user's turn. Resolved at fetch time, so a turn that never downloads a file never acquires one.
 */
export type SharePointCredential = {
  /** The conversation's tenant, used when the attachment carries no `tenantId`. */
  conversationTenantId?: string;
  /** The kind of credential the token comes from, as reported in telemetry. `none` means no token is ever available. */
  kind?: AppAuthCredentialKind;
  /**
   * Acquires an app-only token for `scope` in `tenantId`. `undefined` means no token is available.
   *
   * Throws {@link ClientSecretSharePointTokenError} when the token it got was issued for a client secret.
   */
  token: (scope: string, tenantId: string) => Promise<string | undefined>;
};

/**
 * @internal
 * Thrown by {@link SharePointCredential.token} when the token it got was issued for a client secret. SharePoint doesn't support tokens issued for a client secret for file downloads, so the token isn't sent, and only a pre-authorized download URL is fetched.
 */
export class ClientSecretSharePointTokenError extends Error {
  constructor() {
    super('the SharePoint token was issued for a client secret, which SharePoint doesn\'t support for file downloads, so it isn\'t sent');
    this.name = 'ClientSecretSharePointTokenError';
  }
}

/**
 * @internal
 * Thrown by {@link GraphCredential.token} when the activity isn't one Teams sends, so no token was requested. The message says how. Reading a file then raises a {@link FileCredentialError} that says so, instead of the guidance for missing permissions.
 */
export class UnexpectedActivityError extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'UnexpectedActivityError';
  }
}

/**
 * Whether `url` is under `serviceUrl`: both https, the same origin, and a path starting with the service URL's path, compared case-sensitively.
 *
 * Both are parsed first, so dot segments are resolved before the comparison and cannot climb out of the service URL's path.
 */
export function isUnderServiceUrl(url: string, serviceUrl: string | undefined): boolean {
  if (!serviceUrl) {
    return false;
  }

  let target: URL;
  let base: URL;

  try {
    target = new URL(url);
    base = new URL(serviceUrl);
  } catch {
    return false;
  }

  if (base.protocol !== 'https:' || target.origin !== base.origin) {
    return false;
  }

  // Paths are case-sensitive, so only the hex digits of percent escapes are normalized, since `%2f` and `%2F` are the same escape.
  const normalizeEscapes = (path: string) => path.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toUpperCase());

  // Normalizes to exactly one trailing `/` so a path such as `/amer` cannot match `/americas`.
  const basePath = `${base.pathname.replace(/\/+$/, '')}/`;
  return normalizeEscapes(target.pathname).startsWith(normalizeEscapes(basePath));
}

/**
 * A freshly opened, single-consumption byte stream plus the metadata resolved while opening it.
 */
export type OpenedFileStream = {
  /** The raw response body stream. Uncapped; the caller bounds it. */
  stream: ReadableStream<Uint8Array>;
  /** The URL the bytes were actually fetched from. */
  sourceUrl: string;
  /** MIME type resolved from the response, falling back to the incoming file's. */
  contentType: string;
};

/**
 * Options shared by every scope's download path.
 */
export type OpenFileStreamOptions = {
  priorFetchSucceeded?: boolean;
  /** Identity used to read the file through Graph. On an agentic user's turn the file is always read this way. */
  credential?: GraphCredential;
  /**
   * Credential used for inline images.
   * Absent means inline images cannot be downloaded.
   */
  botApiCredential?: BotApiCredential;
  /**
   * Credential for a personal file's `downloadUrl`: the bot's on the bot's turn, or the agentic app instance's own on an agentic app instance's turn.
   * When absent, only a pre-authorized download URL is fetched, without a token, and any other URL fails without a request. An agentic user's turn has none, and neither does an agentic recipient with no agentic app ID, so the bot's token is never sent in place of an agentic app instance's or an agentic user's.
   */
  sharePointCredential?: SharePointCredential;
  /** Whether the recipient has an agentic ID. With the Graph credential's actor, says why there's no SharePoint credential. */
  agenticTurn?: boolean;
  /** Whether the turn is from Teams. When `false`, says why there's no SharePoint credential. */
  teamsTurn?: boolean;
  /**
   * Optional logger. Which route produced the bytes is otherwise invisible from outside, and the two routes fail in different ways, so a developer diagnosing a download has no way to tell them apart without this.
   */
  log?: ILogger;
  /** Test-only transport override. Takes precedence over `httpClient`. */
  fetch?: FileFetch;
  /** The app's HTTP client, so downloads inherit its User-Agent, middleware, interceptors, and any user-supplied configuration. */
  httpClient?: HttpClient;
  signal?: AbortSignal;
};

/**
 * The transport-agnostic shape both the `fetch` and {@link HttpClient} paths normalize to.
 */
type TransportResponse = {
  status: number;
  statusText: string;
  ok: boolean;
  contentType?: string;
  /** The `Retry-After` header's value, when the response had one. */
  retryAfter?: string;
  /** The URL that answered, after any redirects, when the transport reports it. */
  finalUrl?: string;
  stream?: ReadableStream<Uint8Array>;
  /** Releases the underlying socket for responses whose body we are not going to read. */
  discard: () => void;
  /** The response body as text, for error responses only. Bounded, because this runs on a stream the SDK does not size. */
  readText: () => Promise<string | undefined>;
};

/**
 * Whether an agentic user's file in this scope may be read through Graph.
 *
 * Shared by the attachment mapper and the download dispatcher so the two cannot drift: a file `list()` surfaces on an agentic user's turn is always one `download()` will open. Open in `personal`, `groupChat` and `channel`. Any other scope stays closed.
 */
export function isAgenticUserScopeSupported(scope: ConversationType): boolean {
  return scope === 'personal' || scope === 'groupChat' || scope === 'channel';
}

/**
 * Open a byte stream for an inbound file. The turn's identity picks the route, so every scope's receive path extends this one place rather than branching in callers.
 *
 * On an agentic user's turn, a file is read as that user through Graph, by its sharing link when the card has one and otherwise by its `contentUrl`, in `personal`, `groupChat` and `channel`. On any other turn, a `personal` file is read from its `downloadUrl`. Everything else throws {@link FileScopeNotSupportedError}.
 */
export async function openFileStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  // Inline images live on the Bot API, so neither file route nor its scope restriction applies.
  if (target.attachmentStyle === 'inlineImage') {
    return openInlineImageStream(target, options);
  }

  if (options?.credential?.actor === 'agenticUser') {
    return openAgenticFileStream(target, options);
  }

  if (target.scope === 'personal') {
    return openPersonalFileStream(target, options);
  }

  throw new FileScopeNotSupportedError(target.scope);
}

/**
 * Read a file on an agentic user's turn, through Graph by its sharing link or its `contentUrl`, as the agentic user.
 *
 * The bot's SharePoint token is never requested or sent.
 */
async function openAgenticFileStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  if (!isAgenticUserScopeSupported(target.scope)) {
    throw new FileScopeNotSupportedError(target.scope);
  }

  if (!target.contentUrl) {
    throw new Error('cannot download file: no content URL is available');
  }

  const contentUrl = target.contentUrl;
  const link = sharingLinkOf(target);

  return getTeamsBotApplicationTracer().startActiveSpan(
    APP_SPAN_NAMES.filesDownload,
    { kind: SpanKind.INTERNAL },
    async (span) => {
      try {
        if (link === undefined) {
          return await readRecordingOnSpan(target, contentUrl, APP_FILES_DOWNLOAD_ROUTE.contentUrl, span, options);
        }

        return await readLinkFallingBackToContentUrl(target, link, contentUrl, span, options);
      } catch (err) {
        // Set without a message; the span records the route, status and error code.
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    }
  );
}

/**
 * Read a file by its sharing link, and when the link read gets a 400, 403 or 404, by its `contentUrl` once.
 *
 * When both reads fail with a status, the `contentUrl` read's error is thrown, with the link read's error as its `cause`.
 */
async function readLinkFallingBackToContentUrl(
  target: FileFetchTarget,
  link: string,
  contentUrl: string,
  span: Span,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const linkRead = graphRead(APP_FILES_DOWNLOAD_ROUTE.link);
  try {
    const opened = await openGraphFileStream(target, link, linkRead, options);
    recordOnSpan(span, linkRead);
    return opened;
  } catch (linkError) {
    if (!isFallbackStatus(linkError)) {
      recordOnSpan(span, linkRead);
      throw linkError;
    }

    const answer = linkError.errorCode ? `status ${linkError.status}, code ${linkError.errorCode}` : `status ${linkError.status}`;
    options?.log?.warn(`the file's sharing link couldn't be read (${answer}), so the SDK is reading its contentUrl on the developer's behalf`);
    span.setAttribute(APP_ATTRIBUTE_NAMES.filesDownloadLinkStatus, linkError.status);

    try {
      return await readRecordingOnSpan(target, contentUrl, APP_FILES_DOWNLOAD_ROUTE.fallback, span, options);
    } catch (contentUrlError) {
      if (contentUrlError instanceof FileAccessError || contentUrlError instanceof FileDownloadError) {
        const separator = contentUrlError.message.endsWith('.') ? '' : '.';
        contentUrlError.message += `${separator} The file's sharing link was also tried and failed (${answer}); see cause.`;
        contentUrlError.cause = linkError;
      }

      throw contentUrlError;
    }
  }
}

/** What one Graph read recorded: the counter's attributes, and the service's error code, which goes on the span only. */
type GraphRead = { attributes: Attributes; errorCode?: string };

function graphRead(route: AppFilesDownloadRoute): GraphRead {
  return { attributes: { [APP_ATTRIBUTE_NAMES.filesDownloadRoute]: route } };
}

/** Puts a read's attributes on the span, so the span describes the read that produced the result. */
function recordOnSpan(span: Span, read: GraphRead): void {
  span.setAttributes(read.attributes);
  if (read.errorCode) {
    span.setAttribute(APP_ATTRIBUTE_NAMES.filesDownloadErrorCode, read.errorCode);
  }
}

async function readRecordingOnSpan(
  target: FileFetchTarget,
  sharingUrl: string,
  route: AppFilesDownloadRoute,
  span: Span,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const read = graphRead(route);
  try {
    return await openGraphFileStream(target, sharingUrl, read, options);
  } finally {
    recordOnSpan(span, read);
  }
}

/** Whether a failed link read is one the `contentUrl` read is tried after: a 403, or a 400 or 404. */
function isFallbackStatus(err: unknown): err is FileAccessError | FileDownloadError {
  return (err instanceof FileAccessError && err.status === 403) ||
    (err instanceof FileDownloadError && (err.status === 400 || err.status === 404));
}

/** Trims ASCII whitespace only: space, tab, line feed, vertical tab, form feed and carriage return. */
function trimAsciiWhitespace(value: string): string {
  return value.replace(/^[ \t\n\v\f\r]+|[ \t\n\v\f\r]+$/g, '');
}

/**
 * The sharing link an agentic user's file is read by: the card's trimmed `downloadUrl`, when it starts with `https://` in any letter case.
 * A bot's file card has none: one that names a tenant, or whose `downloadUrl` has a `tempauth` parameter. Its file is read by `contentUrl`.
 */
function sharingLinkOf(target: FileFetchTarget): string | undefined {
  if (target.tenantId && trimAsciiWhitespace(target.tenantId)) {
    return undefined;
  }

  const link = target.downloadUrl ? trimAsciiWhitespace(target.downloadUrl) : '';
  return /^https:\/\//i.test(link) && !isPreAuthorizedUrl(link) ? link : undefined;
}

async function openPersonalFileStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const url = target.downloadUrl;

  if (!url) {
    throw new Error('cannot download personal file: no download URL is available');
  }

  if (!/^https:\/\//i.test(url)) {
    throw new Error('cannot download file: download URL must use https');
  }

  return getTeamsBotApplicationTracer().startActiveSpan(
    APP_SPAN_NAMES.filesDownload,
    { kind: SpanKind.INTERNAL },
    async (span) => {
      try {
        return await fetchPersonalFile(url, target, span, options);
      } catch (err) {
        recordTeamsBotApplicationException(span, err);
        throw err;
      } finally {
        span.end();
      }
    }
  );
}

/**
 * Fetch a personal file's `downloadUrl`, with the bot's app-only SharePoint token when one can be acquired, and record on `span` whether a token was sent and the response's status.
 *
 * Without a token, only a pre-authorized URL is sent. Any other URL throws {@link FileSharePointTokenError} without a request, because SharePoint would reject it. A response whose status isn't a success throws {@link FileUrlExpiredError}, {@link FileAccessError} or {@link FileDownloadError}.
 */
async function fetchPersonalFile(
  url: string,
  target: FileFetchTarget,
  span: Span,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  // A caller that already gave up isn't sent a token request either.
  throwIfCancelled(options?.signal);

  // A token request that's slow or stuck doesn't hold up a caller that gave up. It's left to finish, so its token is cached for the next download.
  const { token: bearer, noTokenReason, failure, message } = await untilCancelled(tryResolveSharePointToken(url, target, options), options?.signal);
  const credentialKind = options?.sharePointCredential
    ? options.sharePointCredential.kind
    : APP_AUTH_CREDENTIAL_KIND.none;
  const preAuthorized = isPreAuthorizedUrl(url);
  const stopped = noTokenReason !== undefined && !preAuthorized;

  // Low-cardinality only, since the counter shares them. Never the URL, which can carry a credential of its own.
  const attributes: Attributes = {
    [APP_ATTRIBUTE_NAMES.filesDownloadToken]: bearer ? APP_FILES_DOWNLOAD_TOKEN.sent : APP_FILES_DOWNLOAD_TOKEN.notSent,
    [APP_ATTRIBUTE_NAMES.filesDownloadUrlPreAuthorized]: preAuthorized,
    [APP_ATTRIBUTE_NAMES.filesDownloadStopped]: stopped,
  };
  if (noTokenReason) {
    attributes[APP_ATTRIBUTE_NAMES.filesDownloadNoTokenReason] = noTokenReasonAttribute(noTokenReason);
  }
  if (credentialKind) {
    attributes[APP_ATTRIBUTE_NAMES.authCredentialKind] = credentialKind;
  }
  span.setAttributes(attributes);

  // Acquiring the token can take a network round trip, so a caller that gave up meanwhile is not sent the request.
  throwIfCancelled(options?.signal);

  if (stopped) {
    // Only a pre-authorized URL works without a token. SharePoint would reject any other with a 401 that doesn't say why, so the request isn't sent and the error says why instead.
    recordTeamsBotFilesDownloadRequest(attributes);
    throw sharePointTokenError(noTokenReason, failure, message);
  }

  if (!bearer) {
    options?.log?.debug('no SharePoint token, so the pre-authorized download URL is sent without one');
  }

  let response: TransportResponse;
  try {
    response = await requestFile(url, options, bearer);
  } catch (err) {
    // No response. Only the caller's own signal says the caller cancelled it, so anything else counts as a network failure.
    attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = options?.signal?.aborted
      ? APP_FILES_DOWNLOAD_ERROR_REASON.cancelled
      : APP_FILES_DOWNLOAD_ERROR_REASON.network;
    span.setAttributes(attributes);
    recordTeamsBotFilesDownloadRequest(attributes);
    throw err;
  }

  attributes[APP_ATTRIBUTE_NAMES.httpResponseStatusCode] = response.status;
  span.setAttribute(APP_ATTRIBUTE_NAMES.httpResponseStatusCode, response.status);

  if (response.ok && response.stream) {
    recordTeamsBotFilesDownloadRequest(attributes);
    const contentType = response.contentType ?? target.contentType ?? 'application/octet-stream';
    return { stream: response.stream, sourceUrl: url, contentType };
  }

  // Classified before the request is counted, so the counter gets the error reason too. The request was sent, so it's counted even when the caller aborts while the error body is read.
  let error: FileUrlExpiredError | FileAccessError | FileDownloadError;
  try {
    error = await downloadUrlError(url, response, Boolean(bearer), attributes, span, options);
  } finally {
    recordTeamsBotFilesDownloadRequest(attributes);
  }
  throw error;
}

/**
 * The error for a `downloadUrl` request whose status isn't a success, with why recorded on `span` and in `attributes`, which the requests counter shares.
 *
 * On a `401` or `403`, the URL's expiry tells an expired URL from a refused request. With no token sent, the URL's own grant is all that authorized it, so it's expired unless the grant is still valid. With a token sent, it's expired only when the grant has passed. The expiry is read only after the refusal, because the bot's clock and SharePoint's can differ.
 */
async function downloadUrlError(
  url: string,
  response: TransportResponse,
  tokenSent: boolean,
  attributes: Attributes,
  span: Span,
  options?: OpenFileStreamOptions
): Promise<FileUrlExpiredError | FileAccessError | FileDownloadError> {
  // Only a small JSON body's error code is kept, never the body. Any other body, such as SharePoint's HTML 401, carries no code and is released unread.
  let errorCode: string | undefined;
  if (isJsonContentType(response.contentType)) {
    const body = await response.readText();
    // The read returns nothing rather than throwing, an abort included, so a caller that gave up gets its abort here, not a download error.
    throwIfCancelled(options?.signal);
    errorCode = extractServiceErrorCode(body);
  } else {
    response.discard();
  }

  if (errorCode) {
    // On the span only, because the counter's attributes have to stay low-cardinality.
    span.setAttribute(APP_ATTRIBUTE_NAMES.filesDownloadErrorCode, errorCode);
  }

  let error: FileUrlExpiredError | FileAccessError | FileDownloadError;
  if (response.status === 401 || response.status === 403) {
    const expiry = downloadUrlExpiry(url);
    attributes[APP_ATTRIBUTE_NAMES.filesDownloadUrlExpired] = APP_FILES_DOWNLOAD_URL_EXPIRED[expiry];

    if (expiry === 'expired' || (!tokenSent && expiry === 'unknown')) {
      // An expired URL is terminal. The SDK doesn't fall back to another identity on the developer's behalf, so the file has to be sent again.
      error = new FileUrlExpiredError(options?.priorFetchSucceeded ? 'reread' : 'firstFetch');
      attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = APP_FILES_DOWNLOAD_ERROR_REASON.expired;
    } else {
      // Not known to have expired, so the URL, issued to the bot's app, was refused for the app.
      error = new FileAccessError(response.status, 'app', undefined, { errorCode, route: 'downloadUrl', urlExpiry: expiry });
      attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = APP_FILES_DOWNLOAD_ERROR_REASON.refused;
    }
  } else {
    const reason = downloadReasonOf(response.status, response.retryAfter);
    error = new FileDownloadError(reason, response.status, { errorCode, retryAfter: response.retryAfter });
    attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = downloadReasonAttribute(reason);
  }

  span.setAttributes(attributes);
  return error;
}

/** Why a download URL request or an agentic user's Graph read failed, for any status that isn't a success other than a `401` or `403`. */
function downloadReasonOf(status: number, retryAfter?: string): FileDownloadReason {
  if (status === 404) {
    return 'notFound';
  }

  // A 503 with Retry-After asks the caller to back off, as a 429 does. Without it, it's an outage.
  if (status === 429 || (status === 503 && retryAfter)) {
    return 'throttled';
  }

  return 'failed';
}

/** The `files.download.error_reason` value for a reason. Exhaustive, so a new reason fails the build here rather than going unrecorded. */
function downloadReasonAttribute(reason: FileDownloadReason): string {
  switch (reason) {
    case 'notFound':
      return APP_FILES_DOWNLOAD_ERROR_REASON.notFound;
    case 'throttled':
      return APP_FILES_DOWNLOAD_ERROR_REASON.throttled;
    case 'failed':
      return APP_FILES_DOWNLOAD_ERROR_REASON.failed;
  }
}

/**
 * Fetch bytes by resolving the item through Graph's `/shares` endpoint.
 *
 * Unlike a personal file's pre-authorized `downloadUrl`, which is fetched without a token when none can be acquired, this is an ordinary authenticated Graph call and fails without a bearer token.
 */
async function openGraphFileStream(
  target: FileFetchTarget,
  sharingUrl: string,
  read: GraphRead,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const actor = options?.credential?.actor;
  // A caller that already gave up isn't sent a token request either.
  throwIfCancelled(options?.signal);
  // A token request that's slow or stuck doesn't hold up a caller that gave up.
  const { token, failure, unexpectedActivity } = await untilCancelled(tryResolveToken(options), options?.signal);

  // The permissions guidance below is for a token without file permissions, not for a token that couldn't be acquired.
  if (failure !== undefined) {
    const error = new FileCredentialError(actor, failure);
    error.message = unexpectedActivity
      ? `cannot fetch file bytes through Graph: unexpected activity: ${failure}`
      : `cannot fetch file bytes through Graph: the agentic user's token could not be acquired${failure ? ` (${failure})` : ''}`;
    // The stack's first line was written with the old message.
    Error.captureStackTrace?.(error, openGraphFileStream);
    throw error;
  }

  // Detectable before any HTTP call, so a missing consent names itself instead of arriving as an opaque Graph 401.
  if (!token || carriesNoGraphPermissions(token)) {
    throw new FileCredentialError(actor);
  }

  // Acquiring the token can take a network round trip, so a caller that gave up meanwhile is not sent the request.
  throwIfCancelled(options?.signal);
  const url = buildDriveItemContentUrl(sharingUrl, options?.credential?.baseUrlRoot);
  options?.log?.debug(`resolving bytes through Graph /shares as '${actor}'`);
  const { attributes } = read;
  let response: TransportResponse;
  try {
    // Tracing is suppressed for the request and its redirects, so HTTP instrumentation records no span holding the request's address.
    response = await context.with(context.active().setValue(SUPPRESS_TRACING_KEY, true), () =>
      requestFile(url, options, token, { Prefer: AGENTIC_USER_GRAPH_PREFER }));
  } catch (err) {
    attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = options?.signal?.aborted
      ? APP_FILES_DOWNLOAD_ERROR_REASON.cancelled
      : APP_FILES_DOWNLOAD_ERROR_REASON.network;
    recordTeamsBotFilesDownloadRequest(attributes);
    throw err;
  }

  attributes[APP_ATTRIBUTE_NAMES.httpResponseStatusCode] = response.status;
  try {
    return await readGraphResponse(target, sharingUrl, url, response, read, options);
  } finally {
    recordTeamsBotFilesDownloadRequest(attributes);
  }
}

/** The bytes from a Graph read's response, or the error for one whose status isn't a success, with why recorded on `read`. */
async function readGraphResponse(
  target: FileFetchTarget,
  sharingUrl: string,
  url: string,
  response: TransportResponse,
  read: GraphRead,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const actor = options?.credential?.actor;
  const { attributes } = read;

  if (!response.ok || !response.stream) {
    // An unexpected status is often diagnosable only from the service message, so Graph's own text is carried.
    const body = await response.readText();
    // The read returns nothing rather than throwing, an abort included, so a caller that gave up gets its abort here, not an access or download error.
    throwIfCancelled(options?.signal);
    const details = serviceTextOf(body, sharingUrl, response.finalUrl);
    // Only a plain identifier is kept, since the code reaches the message, the log and the span as Graph sent it.
    const code = extractServiceErrorCode(body);
    const errorCode = code && /^[A-Za-z0-9._-]{1,64}$/.test(code) ? code : undefined;
    read.errorCode = errorCode;

    if (response.status === 401 || response.status === 403) {
      // The status is carried rather than collapsed: a 401 means the token itself was rejected and a 403 means the identity lacks the grant, and those have different remedies. Within a 403, an unconsented scope and a file never shared are still indistinguishable, so the service's own text is carried too.
      attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = APP_FILES_DOWNLOAD_ERROR_REASON.refused;
      const error = new FileAccessError(response.status, actor, details, { errorCode });
      if (response.status === 401 && answeredByAnotherHost(url, response.finalUrl)) {
        // Graph redirected the read, and the host it redirected to refused it.
        error.message = 'cannot fetch file bytes through Graph: the redirect to SharePoint was refused for the agentic user. The tenant may have turned off pre-authenticated download URLs' +
          (details ? ` (service said: ${details})` : '');
        // The stack's first line was written with the old message.
        Error.captureStackTrace?.(error, readGraphResponse);
      }
      throw error;
    }

    const reason = downloadReasonOf(response.status, response.retryAfter);
    attributes[APP_ATTRIBUTE_NAMES.filesDownloadErrorReason] = downloadReasonAttribute(reason);
    throw new FileDownloadError(reason, response.status, { errorCode, retryAfter: response.retryAfter, details });
  }

  const contentType = response.contentType ?? target.contentType ?? 'application/octet-stream';
  const sourceUrl = read.attributes[APP_ATTRIBUTE_NAMES.filesDownloadRoute] === APP_FILES_DOWNLOAD_ROUTE.link ? url.replace(encodeSharingUrl(sharingUrl), 'u!redacted') : url;
  return { stream: response.stream, sourceUrl, contentType };
}

/**
 * The service's text from an error body, with any address on the read URL's host or on the host that answered, and any encoded sharing link, replaced by `redacted`.
 */
function serviceTextOf(body: string | undefined, readUrl: string, finalUrl?: string): string | undefined {
  const text = extractServiceError(body);
  if (!text) {
    return text;
  }

  const hosts = [readUrl, finalUrl].map((url) => (url && URL.canParse(url) ? new URL(url).hostname : '')).filter(Boolean);
  // A slash may arrive JSON-escaped when the body was too long to parse.
  return hosts.reduce(
    (redacted, host) => redacted.replace(new RegExp(`https?:\\\\?/\\\\?/${host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^\\s"<>]*`, 'gi'), 'redacted'),
    text.replace(/u![A-Za-z0-9_-]+/g, 'redacted')
  );
}

/** Whether a response came from a different host than the one requested. An unknown final URL counts as the same host. */
function answeredByAnotherHost(requested: string, answered?: string): boolean {
  if (!answered) {
    return false;
  }

  try {
    return new URL(answered).host.toLowerCase() !== new URL(requested).host.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * Fetch an inline image's bytes from the Bot API with the turn's Bot API token.
 *
 * The token is sent only to a URL under {@link BotApiCredential.serviceUrl}.
 */
async function openInlineImageStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const url = target.contentUrl;

  if (!url) {
    throw new Error('cannot download inline image: no content URL is available');
  }

  if (!/^https:\/\//i.test(url)) {
    throw new Error('cannot download inline image: content URL must use https');
  }

  const credential = options?.botApiCredential;

  if (!credential) {
    throw new Error('cannot download inline image: no Bot API token is available');
  }

  if (!isUnderServiceUrl(url, credential.serviceUrl)) {
    throw new Error('cannot download inline image: content URL is not under the activity\'s service URL');
  }

  const actor = credential.actor;
  const token = await credential.token();

  if (!token) {
    throw new Error('cannot download inline image: no Bot API token is available');
  }

  options?.log?.debug(`reading inline image bytes from the Bot API as '${actor}'`);
  const response = await requestFile(url, options, token);

  if (response.status === 415) {
    const body = await response.readText();
    throw new InlineImageTransformationError(response.status, actor, extractServiceError(body), extractServiceErrorCode(body));
  }

  if (response.status === 401 || response.status === 403) {
    throw new InlineImageAccessError(response.status, actor, extractServiceError(await response.readText()));
  }

  if (!response.ok || !response.stream) {
    const details = extractServiceError(await response.readText());
    throw new Error(
      `failed to download inline image as '${actor}': ${response.status} ${response.statusText}`.trim() +
        (details ? ` (${details})` : '')
    );
  }

  const contentType = response.contentType ?? target.contentType ?? 'application/octet-stream';
  return { stream: response.stream, sourceUrl: url, contentType };
}

/**
 * Resolve a Graph token without throwing.
 *
 * On the expiry path the caller already holds a more precise error, so an acquisition failure must leave it intact rather than surfacing as an untyped rejection.
 */
async function tryResolveToken(
  options?: OpenFileStreamOptions
): Promise<{ token?: string; failure?: string; unexpectedActivity?: boolean }> {
  if (!options?.credential) {
    return {};
  }

  try {
    return { token: await options.credential.token() };
  } catch (err) {
    const failure = err instanceof Error ? err.message : String(err);
    options.log?.debug(`could not acquire a Graph token: ${failure}`);
    return { failure, unexpectedActivity: err instanceof UnexpectedActivityError };
  }
}

/** A SharePoint token, or why there's none, what failed, and the error message when it's more specific than the reason's own. */
type SharePointTokenResult =
  | { token: string; noTokenReason?: undefined; failure?: undefined; message?: undefined }
  | { token?: undefined; noTokenReason: FileSharePointTokenReason; failure?: unknown; message?: string };

/** No token, because the activity isn't one Teams sends. `detail` says how, and never holds the URL, the tenant or a token. */
function unexpectedActivity(detail: string): SharePointTokenResult {
  return { noTokenReason: 'unexpectedActivity', message: `cannot download file: unexpected activity: ${detail}` };
}

/**
 * The error for a download stopped without a SharePoint token. `message`, when given, replaces the reason's own, so the detail stays off the public constructor.
 */
function sharePointTokenError(reason: FileSharePointTokenReason, failure?: unknown, message?: string): FileSharePointTokenError {
  const error = new FileSharePointTokenError(reason, failure);
  if (message) {
    error.message = message;
    // The stack's first line was written with the old message.
    Error.captureStackTrace?.(error, sharePointTokenError);
  }
  return error;
}

/**
 * Resolve the bot's app-only SharePoint token for a personal file's `downloadUrl`.
 *
 * The token is scoped to the URL's origin and acquired in the attachment's tenant, or the conversation's when the attachment has none. When no token can be acquired, for example because the bot has no service principal in that tenant, this returns why, and the failure when there was one, so the caller can decide whether to send the request.
 */
async function tryResolveSharePointToken(
  url: string,
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<SharePointTokenResult> {
  const credential = options?.sharePointCredential;

  if (!credential) {
    if (options?.teamsTurn === false) {
      return unexpectedActivity('not from Teams');
    }
    if (options?.agenticTurn || options?.credential?.actor === 'agenticUser') {
      return unexpectedActivity('agentic recipient has no agentic app ID');
    }
    return { noTokenReason: 'noCredential', message: 'cannot download file: no SharePoint credential was passed' };
  }

  if (credential.kind === APP_AUTH_CREDENTIAL_KIND.none) {
    return { noTokenReason: 'noCredential' };
  }

  const tenantId = target.tenantId || credential.conversationTenantId;

  if (!tenantId) {
    options?.log?.debug('no tenantId on the file attachment or the conversation, so no SharePoint token was requested');
    return unexpectedActivity('no tenant ID');
  }

  if (!target.tenantId) {
    options?.log?.debug(`no tenantId on the file attachment; using the conversation tenant '${tenantId}'`);
  }

  const scope = `${new URL(url).origin}/.default`;
  const attributes: Attributes = {
    [APP_ATTRIBUTE_NAMES.authFlow]: APP_AUTH_FLOW.appOnly,
    [APP_ATTRIBUTE_NAMES.authCredentialUse]: APP_AUTH_CREDENTIAL_USE.sharePoint,
    [APP_ATTRIBUTE_NAMES.authScope]: scope,
    [APP_ATTRIBUTE_NAMES.authTenantSource]: target.tenantId ? APP_AUTH_TENANT_SOURCE.attachment : APP_AUTH_TENANT_SOURCE.conversation,
  };
  if (credential.kind) {
    attributes[APP_ATTRIBUTE_NAMES.authCredentialKind] = credential.kind;
  }

  return getTeamsBotApplicationTracer().startActiveSpan(
    APP_SPAN_NAMES.authOutbound,
    { kind: SpanKind.CLIENT, attributes },
    async (span): Promise<SharePointTokenResult> => {
      try {
        const token = await credential.token(scope, tenantId);

        if (!token) {
          span.setAttribute(APP_ATTRIBUTE_NAMES.authTokenResult, APP_AUTH_TOKEN_RESULT.none);
          options?.log?.debug('no SharePoint token was returned');
          return { noTokenReason: 'credentialFailed', failure: new Error('the token request returned no token') };
        }

        // The scope comes from the URL, and Entra also issues tokens for hosts that aren't SharePoint, such as Graph.
        // Checking the token's audience rather than the host covers every SharePoint and OneDrive host, including ones
        // this SDK doesn't know about.
        const isSharePoint = isSharePointToken(token);
        if (isSharePoint === undefined) {
          span.setAttribute(APP_ATTRIBUTE_NAMES.authTokenResult, APP_AUTH_TOKEN_RESULT.failed);
          const unreadable = new Error('the SharePoint token couldn\'t be read, so it couldn\'t be checked before sending');
          recordTeamsBotApplicationException(span, unreadable);
          options?.log?.debug('the SharePoint token couldn\'t be read, so it isn\'t sent');
          return { noTokenReason: 'credentialFailed', failure: unreadable };
        }
        if (!isSharePoint) {
          span.setAttribute(APP_ATTRIBUTE_NAMES.authTokenResult, APP_AUTH_TOKEN_RESULT.none);
          options?.log?.debug('the download URL isn\'t on SharePoint or OneDrive, so the token acquired for it isn\'t sent');
          return unexpectedActivity('the download URL isn\'t on SharePoint or OneDrive');
        }

        span.setAttribute(APP_ATTRIBUTE_NAMES.authTokenResult, APP_AUTH_TOKEN_RESULT.acquired);
        options?.log?.debug(`sending an app-only SharePoint token for '${scope}'`);
        return { token };
      } catch (err) {
        if (err instanceof ClientSecretSharePointTokenError) {
          // Not a failure to get a token: the credential gave a client secret's token, and it warned once already.
          span.setAttribute(APP_ATTRIBUTE_NAMES.authTokenResult, APP_AUTH_TOKEN_RESULT.none);
          options?.log?.debug('the SharePoint token was issued for a client secret, so it isn\'t sent');
          return { noTokenReason: 'clientSecretToken' };
        }

        span.setAttribute(APP_ATTRIBUTE_NAMES.authTokenResult, APP_AUTH_TOKEN_RESULT.failed);
        const errorCode = entraErrorCodeOf(err);
        if (errorCode) {
          span.setAttribute(APP_ATTRIBUTE_NAMES.authErrorCode, errorCode);
        }
        recordTeamsBotApplicationException(span, err);
        options?.log?.debug(`could not acquire a SharePoint token: ${(err as Error).message}`);
        return { noTokenReason: 'credentialFailed', failure: err };
      } finally {
        span.end();
      }
    }
  );
}

/**
 * The `files.download.no_token_reason` value for a reason. Exhaustive, so a new reason fails the build here rather than going unrecorded.
 */
function noTokenReasonAttribute(reason: FileSharePointTokenReason): string {
  switch (reason) {
    case 'noCredential':
      return APP_FILES_DOWNLOAD_NO_TOKEN_REASON.noCredential;
    case 'credentialFailed':
      return APP_FILES_DOWNLOAD_NO_TOKEN_REASON.credentialFailed;
    case 'clientSecretToken':
      return APP_FILES_DOWNLOAD_NO_TOKEN_REASON.clientSecretToken;
    case 'unexpectedActivity':
      return APP_FILES_DOWNLOAD_NO_TOKEN_REASON.unexpectedActivity;
  }
}

/**
 * Whether a token was issued for SharePoint, read from its `aud` claim without verifying it, or `undefined` when the token can't be read.
 *
 * Entra sets the audience to SharePoint's app ID, alone or followed by `/` and the host, or to the URL that was requested. A URL counts only on a known SharePoint host, because Entra also sets URL audiences for other services, such as `https://graph.microsoft.com`. Not verified, because this only decides whether to send the token, and SharePoint verifies it.
 */
function isSharePointToken(token: string): boolean | undefined {
  try {
    const payload = token.split('.')[1];

    if (!payload) {
      return undefined;
    }

    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const audience = claims !== null && typeof claims === 'object' && !Array.isArray(claims) ? claims.aud : undefined;

    if (typeof audience !== 'string') {
      return undefined;
    }

    return isSharePointScope(audience);
  } catch {
    return undefined;
  }
}

/** Whether a download URL is pre-authorized, read from its query. Only this is recorded, never the URL. */
function isPreAuthorizedUrl(url: string): boolean {
  try {
    return [...new URL(url).searchParams.keys()].some((key) => key.toLowerCase() === PRE_AUTHORIZED_PARAM);
  } catch {
    return false;
  }
}

/**
 * The permissions a token carries, as a flat list, or `undefined` when the token is not a decodable JWT.
 *
 * An app-only token lists application permissions in `roles`; a delegated or agentic-user token lists scopes in `scp`, space-delimited and absent entirely when there are none. `undefined` and `[]` mean different things and both callers depend on the difference: undecodable is "cannot tell", empty is "decoded, and there is nothing there".
 */
function permissionsOf(token: string): string[] | undefined {
  try {
    const payload = token.split('.')[1];

    if (!payload) {
      return undefined;
    }

    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    const roles: string[] = Array.isArray(claims.roles) ? claims.roles.filter((r: unknown) => typeof r === 'string') : [];
    const scopes = typeof claims.scp === 'string' ? claims.scp.trim().split(/\s+/).filter(Boolean) : [];

    return [...roles, ...scopes];
  } catch {
    return undefined;
  }
}

/**
 * Detect a credential that cannot reach a drive item, before spending a request to find out.
 *
 * Real Graph answers such a token with a `401 generalException` or a `403`, indistinguishable on the wire from a genuine denial but fixed in the identity's consented permissions rather than in file sharing.
 *
 * The predicate is "carries no file-capable permission", not "carries none at all". Emptiness was sufficient while the app rung was the concern, because an app registration with no Graph permissions really does return `roles: []`. It is not sufficient for an Agentic User under `.default`, where a blueprint consented to unrelated scopes such as `Mail.Send` returns a populated `scp` that passes an emptiness check and then fails late as an ambiguous 403.
 *
 * Any `Files.*` or `Sites.*` permission is admitted, which is deliberately generous. `Sites.Selected` is a known false positive: it begins with `Sites.` but grants nothing until an admin allowlists specific sites. A false positive here degrades to the previous behaviour of calling Graph and reporting what it says, which is the safe direction to be wrong in.
 *
 * Fails open on an undecodable token, which proceeds to the call rather than blocking a fetch that might have worked.
 */
function carriesNoGraphPermissions(token: string): boolean {
  const permissions = permissionsOf(token);

  if (permissions === undefined) {
    return false;
  }

  return !permissions.some((p) => /^(files|sites)\./i.test(p));
}

/**
 * Issue the byte request.
 *
 * `bearer` is a parameter rather than downloader configuration because each path sends a different token: the personal `downloadUrl` gets only the bot's SharePoint token, or none, Graph gets the Graph token, and an inline image gets the Bot API token. Hoisting auth into shared setup would send one service's token to another, which is the dangerous direction: it leaks a bot token to storage for every bot working today, whereas forgetting it on one path fails immediately and only there.
 *
 * `headers` are sent alongside it, and never replace `Authorization`.
 */
async function requestFile(
  url: string,
  options?: OpenFileStreamOptions,
  bearer?: string,
  headers?: Record<string, string>
): Promise<TransportResponse> {
  if (options?.fetch) {
    const sent = { ...headers, ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
    return fromFetchResponse(
      await options.fetch(url, {
        signal: options.signal,
        ...(Object.keys(sent).length ? { headers: sent } : {}),
      })
    );
  }

  if (options?.httpClient) {
    return requestViaHttpClient(url, options.httpClient, options.signal, bearer, headers);
  }

  throw new Error('cannot download file: no HTTP client is available');
}

/** Settles as `promise` does, or throws {@link throwIfCancelled}'s cancel error as soon as the caller aborts, without waiting for `promise`. */
function untilCancelled<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CanceledError());
    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/** Throws the HTTP client's own cancel error when the caller already aborted, so `axios.isCancel` recognizes it. */
function throwIfCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new CanceledError();
  }
}

/**
 * Leave the request's URL, its `Authorization` header and the request object out of an error the HTTP client threw for a file request when the error is logged or serialized.
 * `Authorization` is removed from the error's config, and the URL and request object stay readable on it.
 * The error is otherwise left as the client threw it.
 */
function hideRequestDetails(err: unknown): void {
  if (!err || typeof err !== 'object') {
    return;
  }

  const config = (err as { config?: unknown }).config;
  if (config && typeof config === 'object') {
    const url = Object.getOwnPropertyDescriptor(config, 'url');
    if (url?.enumerable && url.configurable) {
      Object.defineProperty(config, 'url', { ...url, enumerable: false });
    }
  }

  const headers = (config as { headers?: unknown } | undefined)?.headers;
  if (headers && typeof headers === 'object') {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === 'authorization') {
        delete (headers as Record<string, unknown>)[name];
      }
    }
  }

  // The client's request object holds the headers it sent. It stays readable, since callers check `err.request` to tell a request that got no response from one never sent, but logging the error skips it.
  const request = Object.getOwnPropertyDescriptor(err, 'request');
  if (request?.enumerable && request.configurable) {
    Object.defineProperty(err, 'request', { ...request, enumerable: false });
  }
}

async function requestViaHttpClient(
  url: string,
  client: HttpClient,
  signal?: AbortSignal,
  bearer?: string,
  headers?: Record<string, string>
): Promise<TransportResponse> {
  const originalHost = new URL(url).host.toLowerCase();
  let response: Awaited<ReturnType<typeof client.get<Readable>>>;
  try {
    response = await client.get<Readable>(url, {
      responseType: 'stream',
      signal,
      // Send only `bearer`, or nothing. The shared client's own token must not ride along to file storage. `token` only suppresses the token-derived header, so a client-configured default `Authorization` must be overridden too, or `withConfig` merges it in and sends it to third-party storage.
      token: () => bearer,
      headers: { ...headers, Authorization: bearer ? `Bearer ${bearer}` : undefined },
      // We map 401/403 onto typed errors ourselves, so keep axios from throwing first.
      validateStatus: () => true,
      // Storage answers with a 302 to the host actually holding the bytes, so redirects have to be followed. They must not be followed *down* to plaintext: an `https` to `http` hop would put the file's bytes on the wire in the clear.
      beforeRedirect: (redirect: Record<string, any>) => {
        if (redirect.protocol !== 'https:') {
          throw new Error(
            `cannot download file: a redirect destination must use https, got "${redirect.protocol}//${redirect.host ?? redirect.hostname}". The file's bytes would cross that hop in the clear.`
          );
        }

        // The redirect follower keeps `Authorization` on a hop to a subdomain, so the token is dropped here whenever the host changes.
        if (String(redirect.host ?? redirect.hostname ?? '').toLowerCase() !== originalHost) {
          for (const name of Object.keys(redirect.headers ?? {})) {
            if (name.toLowerCase() === 'authorization') {
              delete redirect.headers[name];
            }
          }
        }
      },
    });
  } catch (err) {
    hideRequestDetails(err);
    throw err;
  }

  const body: Readable | undefined = response.data;
  // Aborting after the headers fails the body with the client's own error, which still carries the request's headers.
  body?.on('error', hideRequestDetails);
  const contentTypeHeader = response.headers?.['content-type'];
  const retryAfterHeader = response.headers?.['retry-after'];

  return {
    status: response.status,
    statusText: response.statusText ?? '',
    ok: response.status >= 200 && response.status < 300,
    contentType: typeof contentTypeHeader === 'string' ? contentTypeHeader : undefined,
    retryAfter: typeof retryAfterHeader === 'string' && retryAfterHeader.trim() ? retryAfterHeader.trim() : undefined,
    finalUrl: (response.request as { res?: { responseUrl?: string } } | undefined)?.res?.responseUrl,
    // `packages/apps` is Node-only, so adapting Node's `Readable` to a web `ReadableStream` is safe here.
    stream: body ? (Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>) : undefined,
    discard: () => body?.destroy(),
    readText: async () => (body ? readErrorBodyWithin(body, () => body.destroy()) : undefined),
  };
}

function fromFetchResponse(response: Response): TransportResponse {
  const retryAfter = response.headers.get('retry-after')?.trim();

  return {
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
    finalUrl: response.url || undefined,
    contentType: response.headers.get('content-type') ?? undefined,
    retryAfter: retryAfter || undefined,
    stream: response.body ?? undefined,
    discard: () => {
      void response.body?.cancel().catch(() => { });
    },
    readText: async () => {
      if (!response.body) {
        return undefined;
      }

      // Cancelled through the reader, because the stream itself is locked to it while it's read.
      const reader = response.body.getReader();
      return readErrorBodyWithin(streamChunks(reader), () => void reader.cancel().catch(() => { }));
    },
  };
}

/**
 * Read a byte stream to completion into a single `Uint8Array`.
 */
export async function collectStream(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      if (value) {
        total += value.byteLength;
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
}
