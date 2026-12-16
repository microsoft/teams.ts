import { Readable } from 'stream';

import { ConversationType } from '@microsoft/teams.api';
import { Client as HttpClient, ILogger } from '@microsoft/teams.common';

import {
  FileAccessError,
  FileActor,
  FileCredentialError,
  FileScopeNotSupportedError,
  FileUrlExpiredError,
  InlineImageAccessError,
  InlineImageTransformationError,
} from './errors';
import { buildDriveItemContentUrl } from './graph-share';
import { AttachmentStyle } from './types';

/** The `Prefer` value sent on Graph reads on an agentic user's turn. */
const AGENTIC_USER_GRAPH_PREFER = 'useGraphUrl';

/** How much of an error body to keep. Enough for a Graph error envelope, small enough to never matter. */
const ERROR_BODY_LIMIT = 2048;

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

/** Iterate a web stream so {@link readBoundedUtf8} can stop early, which `Response.text()` gives no opportunity to do. */
async function* streamChunks(stream: ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        return;
      }

      if (value) {
        yield value;
      }
    }
  } finally {
    reader.releaseLock();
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
  /** Conversation scope; the dispatcher is keyed on this. */
  scope: ConversationType;
  /** Short-lived, pre-authorized download URL (personal scope). */
  downloadUrl?: string;
  /**
   * Browsable URL to the item, used as the Graph sharing locator when no `downloadUrl` is present.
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
  /** Whether the turn is an agentic app instance's: an agentic recipient with no agentic user ID. */
  agenticAppInstance?: boolean;
};

/** Whether `credential` is an agentic user's, and not an agentic app instance's. */
export function isAgenticUserTurn(credential: GraphCredential | undefined): boolean {
  return credential?.actor === 'agenticUser' && !credential.agenticAppInstance;
}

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
  /** Credential used for the Graph fetch path. Absent means no Graph route is available, so an expired URL cannot be recovered. */
  credential?: GraphCredential;
  /**
   * Credential used for inline images.
   * Absent means inline images cannot be downloaded.
   */
  botApiCredential?: BotApiCredential;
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
  stream?: ReadableStream<Uint8Array>;
  /** Releases the underlying socket for responses whose body we are not going to read. */
  discard: () => void;
  /** The response body as text, for error responses only. Bounded, because this runs on a stream the SDK does not size. */
  readText: () => Promise<string | undefined>;
};

/**
 * Whether a file may be read through Graph via its `contentUrl` in this scope, as this actor.
 *
 * Shared by the attachment mapper and the download dispatcher so the two cannot drift: a file `list()` surfaces on its `contentUrl` is always one `download()` will open. `personal` is open to every actor. `groupChat` and `channel` are open only to an agentic user, the only identity the platform delivers files to there at this time. Any other scope stays closed.
 */
export function isGraphRouteOpen(scope: ConversationType, actor: FileActor | undefined): boolean {
  if (scope === 'personal') {
    return true;
  }

  return actor === 'agenticUser' && (scope === 'groupChat' || scope === 'channel');
}

/**
 * Open a byte stream for an inbound file, keyed on its conversation scope so every scope's receive path extends this one place rather than branching in callers.
 *
 * On an agentic user's turn, a file opens through Graph via its `contentUrl`, in the scopes {@link isGraphRouteOpen} allows. Otherwise `personal` takes either route. In `groupChat` and `channel` the platform delivers file attachments only to an agentic user, each carrying just a `contentUrl`, so they open only through Graph, as {@link isGraphRouteOpen} decides. Everything else throws {@link FileScopeNotSupportedError}.
 */
export async function openFileStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  // Inline images live on the Bot API, so neither file route nor its scope restriction applies.
  if (target.attachmentStyle === 'inlineImage') {
    return openInlineImageStream(target, options);
  }

  if (isAgenticUserTurn(options?.credential)) {
    return openAgenticFileStream(target, options);
  }

  if (target.scope === 'personal') {
    return openPersonalFileStream(target, options);
  }

  // A `downloadUrl` outside `personal` keeps the scope error: that route is unvalidated there, and Graph is never substituted for a URL the platform supplied.
  if (!target.downloadUrl && target.contentUrl && isGraphRouteOpen(target.scope, options?.credential?.actor)) {
    return openGraphFileStream(target, target.contentUrl, options);
  }

  throw new FileScopeNotSupportedError(target.scope);
}

/** Read a file on an agentic user's turn, through Graph via its `contentUrl`, as the agentic user. */
async function openAgenticFileStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  if (!isGraphRouteOpen(target.scope, 'agenticUser')) {
    throw new FileScopeNotSupportedError(target.scope);
  }

  if (!target.contentUrl) {
    throw new Error('cannot download file: no content URL is available');
  }

  return openGraphFileStream(target, target.contentUrl, options);
}

async function openPersonalFileStream(
  target: FileFetchTarget,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const url = target.downloadUrl;

  // A browsable `contentUrl` arrives in place of a `downloadUrl`, so Graph is the only route to the bytes.
  if (!url) {
    if (!target.contentUrl) {
      throw new Error('cannot download personal file: no download URL is available');
    }

    return openGraphFileStream(target, target.contentUrl, options);
  }

  if (!/^https:\/\//i.test(url)) {
    throw new Error('cannot download file: download URL must use https');
  }

  const response = await requestFile(url, options);

  if (response.status === 401 || response.status === 403) {
    response.discard();

    // Terminal. The URL carried its own credential and that credential has lapsed, and the SDK does not perform a fallback via app identity or user-delegated permissions on the developer's behalf. The file has to be sent again.
    throw new FileUrlExpiredError(options?.priorFetchSucceeded ? 'reread' : 'firstFetch');
  }

  if (!response.ok || !response.stream) {
    response.discard();
    throw new Error(`failed to download file: ${response.status} ${response.statusText}`.trim());
  }

  const contentType = response.contentType ?? target.contentType ?? 'application/octet-stream';
  return { stream: response.stream, sourceUrl: url, contentType };
}

/**
 * Fetch bytes by resolving the item through Graph's `/shares` endpoint.
 *
 * Unlike the pre-authorized path, which strips `Authorization`, this is an ordinary authenticated Graph call and fails without a bearer token.
 */
async function openGraphFileStream(
  target: FileFetchTarget,
  sharingUrl: string,
  options?: OpenFileStreamOptions
): Promise<OpenedFileStream> {
  const actor = options?.credential?.actor;
  const { token, failure } = await tryResolveToken(options);

  // Detectable before any HTTP call, so a missing consent names itself instead of arriving as an opaque Graph 401.
  if (!token || carriesNoGraphPermissions(token)) {
    // An acquisition that threw is not the same as an identity with no permissions, and the guidance for one is wrong for the other, so the cause is carried rather than dropped.
    throw new FileCredentialError(actor, failure);
  }

  const url = buildDriveItemContentUrl(sharingUrl, options?.credential?.baseUrlRoot);
  options?.log?.debug(`resolving bytes through Graph /shares as '${actor}'`);
  const response = await requestFile(url, options, token, isAgenticUserTurn(options?.credential) ? { Prefer: AGENTIC_USER_GRAPH_PREFER } : undefined);

  if (response.status === 401 || response.status === 403) {
    // The status is carried rather than collapsed: a 401 means the token itself was rejected and a 403 means the identity lacks the grant, and those have different remedies. Within a 403, an unconsented scope and a file never shared are still indistinguishable, so the service's own text is carried too.
    throw new FileAccessError(response.status, actor, extractServiceError(await response.readText()));
  }

  if (!response.ok || !response.stream) {
    // Carry Graph's own text and name the identity, as the 401/403 arm does.
    // An unexpected status here is often diagnosable only from the service message, so discarding it would leave the caller a bare status code.
    const details = extractServiceError(await response.readText());
    throw new Error(
      `failed to download file through Graph as '${actor ?? 'app'}': ${response.status} ${response.statusText}`.trim() +
        (details ? ` (${details})` : '')
    );
  }

  const contentType = response.contentType ?? target.contentType ?? 'application/octet-stream';
  return { stream: response.stream, sourceUrl: url, contentType };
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
 * Issue the byte request.
 *
 * `bearer` is a parameter rather than downloader configuration because the two paths need opposite behaviour: the pre-authorized URL must send no `Authorization`, Graph requires one. Hoisting auth into shared setup breaks the first case, which is the dangerous direction: it leaks a bot token to third-party storage for every bot working today, whereas forgetting it on the Graph path fails immediately and only there.
 */
/**
 * Resolve a Graph token without throwing.
 *
 * On the expiry path the caller already holds a more precise error, so an acquisition failure must leave it intact rather than surfacing as an untyped rejection.
 */
async function tryResolveToken(options?: OpenFileStreamOptions): Promise<{ token?: string; failure?: string }> {
  if (!options?.credential) {
    return {};
  }

  try {
    return { token: await options.credential.token() };
  } catch (err) {
    const failure = (err as Error).message;
    options.log?.debug(`could not acquire a Graph token: ${failure}`);
    return { failure };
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

async function requestViaHttpClient(
  url: string,
  client: HttpClient,
  signal?: AbortSignal,
  bearer?: string,
  headers?: Record<string, string>
): Promise<TransportResponse> {
  const originalHost = new URL(url).host.toLowerCase();
  const response = await client.get<Readable>(url, {
    responseType: 'stream',
    signal,
    // No bearer means the pre-authorized path, whose URL carries its own credential and can be rejected if a bot token rides along. `token` only suppresses the token-derived header, so a client-configured default `Authorization` must be overridden too, or `withConfig` merges it in and sends it to third-party storage.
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

  const body: Readable | undefined = response.data;
  const contentTypeHeader = response.headers?.['content-type'];

  return {
    status: response.status,
    statusText: response.statusText ?? '',
    ok: response.status >= 200 && response.status < 300,
    contentType: typeof contentTypeHeader === 'string' ? contentTypeHeader : undefined,
    // `packages/apps` is Node-only, so adapting Node's `Readable` to a web `ReadableStream` is safe here.
    stream: body ? (Readable.toWeb(body) as unknown as ReadableStream<Uint8Array>) : undefined,
    discard: () => body?.destroy(),
    readText: async () => {
      if (!body) {
        return undefined;
      }

      try {
        const text = await readBoundedUtf8(body);

        body.destroy();
        return truncate(text);
      } catch {
        body.destroy();
        return undefined;
      }
    },
  };
}

function fromFetchResponse(response: Response): TransportResponse {
  return {
    status: response.status,
    statusText: response.statusText,
    ok: response.ok,
    contentType: response.headers.get('content-type') ?? undefined,
    stream: response.body ?? undefined,
    discard: () => {
      void response.body?.cancel().catch(() => { });
    },
    readText: async () => {
      if (!response.body) {
        return undefined;
      }

      try {
        return truncate(await readBoundedUtf8(streamChunks(response.body)));
      } catch {
        return undefined;
      }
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
