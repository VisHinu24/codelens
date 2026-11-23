/**
 * Stored API traces keep request bodies and up to 1.5 KB of raw responses, which can hold the
 * test user's password, its JWT and leaked hashes. Nothing leaves the API without passing here.
 */
const MASK = '[hidden]';
const SENSITIVE_KEY =
  /pass(word|wd|code)?$|^pwd$|secret|token|authorization|api[-_]?key|cookie|hash|salt|session[-_]?id|private[-_]?key/i;

const JWT = /\beyJ[\w-]{4,}\.[\w-]{4,}\.[\w-]*/g;
const BCRYPT = /\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}/g;
const BEARER = /\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;
const LIVE_KEY =
  /\b(sk_(?:live|test)_[\w]{8,}|gsk_[\w]{16,}|sk-[\w-]{20,}|AKIA[0-9A-Z]{16}|ghp_[\w]{20,})\b/g;
// `"password": "x"`, `password=x`, also in truncated JSON that can't be parsed.
const KEY_VALUE =
  /(["']?)([\w-]*(?:password|passwd|pwd|secret|token|api[-_]?key|authorization|cookie)[\w-]*)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"?|'(?:[^'\\]|\\.)*'?|[^\s,&;}]+)/gi;

/** Masks credentials in free text: tokens, hashes, keys, URL passwords, `key=value` secrets. */
export function maskText(text: string): string {
  return text
    .replace(JWT, MASK)
    .replace(BCRYPT, MASK)
    .replace(BEARER, `$1 ${MASK}`)
    .replace(URL_CREDENTIALS, `$1${MASK}@`)
    .replace(LIVE_KEY, MASK)
    .replace(KEY_VALUE, (_m, q: string, key: string, sep: string) => `${q}${key}${q}${sep}${MASK}`);
}

/** Masks a parsed JSON value: sensitive keys lose their value, every string is scanned. */
export function maskValue(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return maskText(value);
  if (depth > 12 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => maskValue(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => [
      k,
      SENSITIVE_KEY.test(k) ? MASK : maskValue(v, depth + 1),
    ]),
  );
}

/** A response or request body: masked as JSON when it parses, as text when it doesn't. */
export function maskBody(body: unknown): string | null {
  if (body === undefined || body === null || body === '') return null;
  if (typeof body !== 'string') return JSON.stringify(maskValue(body), null, 2);
  try {
    return JSON.stringify(maskValue(JSON.parse(body)), null, 2);
  } catch {
    return maskText(body);
  }
}

export function maskHeaders(headers: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).map(([k, v]) => [
      k,
      SENSITIVE_KEY.test(k) ? MASK : maskText(String(v)),
    ]),
  );
}
