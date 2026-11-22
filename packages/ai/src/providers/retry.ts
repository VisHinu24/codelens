/** Waiting and retrying on rate limits (429) and server errors, shared by the HTTP providers. */

export const sleep = (ms: number) => new Promise<void>((ok) => setTimeout(ok, ms));

/** `2.5`, `2.122s`, `1m26.4s`, `450ms` → milliseconds; null when unreadable. */
export function parseWait(value: string | null | undefined): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.ceil(Number(v) * 1000);
  const m = /^(?:(\d+)h)?(?:(\d+)m(?!s))?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?$/.exec(v);
  if (!m || !m.slice(1).some(Boolean)) return null;
  const [, h = 0, min = 0, s = 0, ms = 0] = m;
  return Math.ceil(Number(h) * 3_600_000 + Number(min) * 60_000 + Number(s) * 1000 + Number(ms));
}

export const isRetryableStatus = (status: number) => status === 429 || status >= 500;

/** How long to wait before attempt `attempt + 1`: the server's hint if it gave one, else backoff. */
export function retryDelay(attempt: number, hintMs: number | null, maxMs: number) {
  const backoff = Math.min(maxMs, 1000 * 2 ** attempt);
  return Math.min(maxMs, hintMs !== null ? hintMs + 250 : backoff);
}
