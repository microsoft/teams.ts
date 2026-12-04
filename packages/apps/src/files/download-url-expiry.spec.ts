import { downloadUrlExpiry } from './download-url-expiry';

const NOW = Date.UTC(2026, 10, 11, 12, 0, 0);
const MINUTE = 60 * 1000;
const DOWNLOAD_URL = 'https://contoso.sharepoint.com/personal/a/_layouts/15/download.aspx?UniqueId=1';

/** The `exp` claim, in seconds, for a time `ms` from now. */
const expIn = (ms: number) => (NOW + ms) / 1000;

const encode = (value: unknown, encoding: BufferEncoding = 'base64url') =>
  Buffer.from(JSON.stringify(value)).toString(encoding);

/** A synthetic grant with the claims between two placeholder segments. */
const grant = (claims: unknown, first: unknown = 'x') =>
  `${typeof first === 'string' ? first : encode(first)}.${encode(claims)}.x`;

const urlWith = (value: string) => `${DOWNLOAD_URL}&tempauth=${encodeURIComponent(value)}`;

describe('downloadUrlExpiry', () => {
  it.each([
    { when: 'an hour ago', offset: -60 * MINUTE, expected: 'expired' },
    { when: 'a second ago', offset: -1000, expected: 'expired' },
    { when: 'now', offset: 0, expected: 'expired' },
    { when: 'a second away', offset: 1000, expected: 'fresh' },
    { when: '4 minutes away', offset: 4 * MINUTE, expected: 'fresh' },
    { when: 'an hour away', offset: 60 * MINUTE, expected: 'fresh' },
  ])('reads an exp $when as $expected', ({ offset, expected }) => {
    expect(downloadUrlExpiry(urlWith(grant({ exp: expIn(offset) })), NOW)).toBe(expected);
  });

  it('uses the current time when none is given', () => {
    const exp = Math.floor(Date.now() / 1000) + 3600;

    expect(downloadUrlExpiry(urlWith(grant({ exp })))).toBe('fresh');
  });

  it.each([
    ['upper case', 'TEMPAUTH'],
    ['mixed case', 'TempAuth'],
  ])('reads the parameter in %s', (_name, param) => {
    expect(downloadUrlExpiry(`${DOWNLOAD_URL}&${param}=${grant({ exp: expIn(-60 * MINUTE) })}`, NOW)).toBe('expired');
  });

  it('ignores other query parameters', () => {
    expect(downloadUrlExpiry(`${DOWNLOAD_URL}&other=${grant({ exp: expIn(60 * MINUTE) })}`, NOW)).toBe('unknown');
  });

  it.each([
    { when: 'an hour away', offset: 60 * MINUTE, expected: 'fresh' },
    { when: 'an hour ago', offset: -60 * MINUTE, expected: 'expired' },
  ])('reads an exp $when held as a digit-only string as $expected', ({ offset, expected }) => {
    expect(downloadUrlExpiry(urlWith(grant({ exp: String(expIn(offset)) })), NOW)).toBe(expected);
  });

  it('reads an exp held as a fractional number', () => {
    expect(downloadUrlExpiry(urlWith(grant({ exp: expIn(60 * MINUTE) + 0.5 })), NOW)).toBe('fresh');
  });

  it('reads a negative exp as expired', () => {
    expect(downloadUrlExpiry(urlWith(grant({ exp: -1 })), NOW)).toBe('expired');
  });

  it('reads the claims from the first segment', () => {
    expect(downloadUrlExpiry(urlWith(`${encode({ exp: expIn(60 * MINUTE) })}.x`), NOW)).toBe('fresh');
  });

  it('reads a grant with more segments', () => {
    expect(downloadUrlExpiry(urlWith(`${grant({ exp: expIn(60 * MINUTE) })}.x.x`), NOW)).toBe('fresh');
  });

  it('skips an array segment and uses the claims after it', () => {
    expect(downloadUrlExpiry(urlWith(grant({ exp: expIn(60 * MINUTE) }, ['exp'])), NOW)).toBe('fresh');
  });

  it('uses a later segment with an exp over an earlier JSON segment without one', () => {
    expect(downloadUrlExpiry(urlWith(grant({ exp: expIn(-60 * MINUTE) }, { other: 'x' })), NOW)).toBe('expired');
  });

  it('reads a padded standard-alphabet segment whose + arrived as a space', () => {
    const segment = encode({ exp: expIn(60 * MINUTE), pad: '~~~???x' }, 'base64');
    // Left unencoded, as in a URL whose value wasn't URL-encoded, so query parsing turns the `+` into a space.
    const url = `${DOWNLOAD_URL}&tempauth=x.${segment}.x`;

    expect(segment).toMatch(/\+.*\/.*=$/);
    expect([...new URL(url).searchParams.values()].pop()).toContain(' ');
    expect(downloadUrlExpiry(url, NOW)).toBe('fresh');
  });

  it.each([
    { name: 'a non-digit string', exp: 'tomorrow' },
    { name: 'a negative number as a string', exp: '-1' },
    { name: 'a decimal string', exp: '1794402000.5' },
    { name: 'a digit string too long for a number', exp: '9'.repeat(400) },
    { name: 'null', exp: null },
    { name: 'an object', exp: { seconds: 1794402000 } },
  ])('reads an exp held as $name as unknown', ({ exp }) => {
    expect(downloadUrlExpiry(urlWith(grant({ exp })), NOW)).toBe('unknown');
  });

  it.each([
    { name: 'a URL that isn\'t pre-authorized', url: DOWNLOAD_URL },
    { name: 'an empty value', url: `${DOWNLOAD_URL}&tempauth=` },
    { name: 'a value with no JSON segment', url: urlWith('x.y.z') },
    { name: 'a value that can\'t be read', url: `${DOWNLOAD_URL}&tempauth=x.not-json` },
    { name: 'claims with no exp', url: urlWith(grant({ other: 'x' })) },
    { name: 'a value that isn\'t a URL', url: 'not a url' },
  ])('reads $name as unknown', ({ url }) => {
    expect(downloadUrlExpiry(url, NOW)).toBe('unknown');
  });
});
