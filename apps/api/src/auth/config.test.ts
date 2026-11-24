import { describe, expect, it } from 'vitest';
import { authConfigFromEnv, AuthEnvSchema } from './config';
import { parseCookies, signValue, unsignValue } from './cookies';

const parse = (env: Record<string, string>) => AuthEnvSchema.parse(env);
const SECRET = Buffer.alloc(32, 7).toString('base64');
const GOOGLE = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' };

describe('auth config', () => {
  it('has a development login and no Google by default outside production', () => {
    const c = authConfigFromEnv(parse({}), 'development');
    expect(c).toMatchObject({ devLogin: true, google: null, secureCookies: false });
  });

  it('refuses to start production without Google, a cookie secret and https', () => {
    expect(() => authConfigFromEnv(parse({}), 'production')).toThrow(/GOOGLE_CLIENT_ID/);
    expect(() =>
      authConfigFromEnv(parse({ ...GOOGLE, APP_ORIGIN: 'https://codelens.example' }), 'production'),
    ).toThrow(/AUTH_COOKIE_SECRET/);
    expect(() =>
      authConfigFromEnv(parse({ ...GOOGLE, AUTH_COOKIE_SECRET: SECRET }), 'production'),
    ).toThrow(/https/);
    expect(() =>
      authConfigFromEnv(
        parse({
          ...GOOGLE,
          AUTH_COOKIE_SECRET: SECRET,
          APP_ORIGIN: 'https://codelens.example',
          DEV_LOGIN: 'true',
        }),
        'production',
      ),
    ).toThrow(/DEV_LOGIN/);
  });

  it('starts production with everything set, without a development login', () => {
    const c = authConfigFromEnv(
      parse({ ...GOOGLE, AUTH_COOKIE_SECRET: SECRET, APP_ORIGIN: 'https://codelens.example/' }),
      'production',
    );
    expect(c).toMatchObject({ devLogin: false, secureCookies: true });
    expect(c.google?.redirectUri).toBe('https://codelens.example/api/auth/google/callback');
  });
});

describe('cookies', () => {
  it('parses a header and ignores malformed parts', () => {
    expect(parseCookies('a=1; b=x%20y; bad; c=%E0%A4%A')).toEqual({ a: '1', b: 'x y' });
  });

  it('detects a tampered signed value', () => {
    const key = Buffer.alloc(32, 1);
    const signed = signValue('hello', key);
    expect(unsignValue(signed, key)).toBe('hello');
    expect(unsignValue(signed.replace('hello', 'jello'), key)).toBeNull();
    expect(unsignValue(signed, Buffer.alloc(32, 2))).toBeNull();
  });
});
