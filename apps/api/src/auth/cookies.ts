import { createHmac, timingSafeEqual } from 'node:crypto';

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    const name = part.slice(0, i).trim();
    try {
      out[name] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      // A malformed cookie is ignored, not an error.
    }
  }
  return out;
}

export type CookieOptions = {
  maxAgeSec?: number;
  secure: boolean;
  sameSite?: 'Lax' | 'Strict';
};

/** HttpOnly always: no script on the page can read session or sign-in cookies. */
export function serializeCookie(name: string, value: string, opts: CookieOptions) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly'];
  parts.push(`SameSite=${opts.sameSite ?? 'Lax'}`);
  if (opts.secure) parts.push('Secure');
  if (opts.maxAgeSec !== undefined) parts.push(`Max-Age=${opts.maxAgeSec}`);
  return parts.join('; ');
}

export const clearCookie = (name: string, secure: boolean) =>
  serializeCookie(name, '', { secure, maxAgeSec: 0 });

const mac = (value: string, key: Buffer) =>
  createHmac('sha256', key).update(value).digest('base64url');

/** `value.mac`: the server can tell its own cookie from one a browser made up. */
export const signValue = (value: string, key: Buffer) => `${value}.${mac(value, key)}`;

export function unsignValue(signed: string | undefined, key: Buffer): string | null {
  if (!signed) return null;
  const i = signed.lastIndexOf('.');
  if (i < 1) return null;
  const value = signed.slice(0, i);
  const given = Buffer.from(signed.slice(i + 1));
  const expected = Buffer.from(mac(value, key));
  return given.length === expected.length && timingSafeEqual(given, expected) ? value : null;
}
