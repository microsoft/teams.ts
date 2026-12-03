/** The query parameter that pre-authorizes a URL. */
export const PRE_AUTHORIZED_PARAM = 'tempauth';

/**
 * What a pre-authorized download URL says about its expiry.
 * - `expired`: the expiry has passed.
 * - `fresh`: the expiry hasn't passed yet.
 * - `unknown`: the URL isn't pre-authorized, or its expiry can't be read.
 */
export type DownloadUrlExpiry = 'expired' | 'fresh' | 'unknown';

/**
 * Read a pre-authorized download URL's expiry, by the bot's clock.
 *
 * Tells an expired URL from a refused one. Read only after SharePoint refuses the URL, never before sending, because the bot's clock and SharePoint's can differ. The expiry is read only from the `tempauth` query parameter, matched case-insensitively.
 */
export function downloadUrlExpiry(url: string, now: number = Date.now()): DownloadUrlExpiry {
  let params: URLSearchParams;
  try {
    params = new URL(url).searchParams;
  } catch {
    return 'unknown';
  }

  const value = [...params].find(([key]) => key.toLowerCase() === PRE_AUTHORIZED_PARAM)?.[1];
  if (value === undefined) {
    return 'unknown';
  }

  const exp = claimSeconds(grantClaims(value)?.exp);
  if (exp === undefined) {
    return 'unknown';
  }

  return exp * 1000 > now ? 'fresh' : 'expired';
}

/**
 * Reads `exp` from the first dot-separated segment that decodes to a JSON object with an `exp` claim. Anything unexpected reads as `unknown`.
 */
function grantClaims(value: string): Record<string, unknown> | undefined {
  // Query parsing turns a `+` into a space, so it's put back before decoding.
  for (const segment of value.replace(/ /g, '+').split('.')) {
    try {
      // Node's base64url decoder also accepts the standard alphabet and missing padding.
      const claims = JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
      if (claims && typeof claims === 'object' && !Array.isArray(claims) && 'exp' in claims) {
        return claims;
      }
    } catch {
      // Not a JSON segment.
    }
  }

  return undefined;
}

/** A claim time in seconds, from a finite number or a digit-only string. */
function claimSeconds(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && /^\d+$/.test(value)) {
    // Too many digits parse as infinity, which isn't a time either.
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds : undefined;
  }

  return undefined;
}
