import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import type { GoogleConfig } from './google';

export type AuthConfig = {
  /** Where the web app is served; sign-in redirects end here and state changes must come from it. */
  appOrigin: string;
  /** Signs the short-lived sign-in cookie. */
  cookieKey: Buffer;
  /** Cookies get `Secure` when the app is served over https. */
  secureCookies: boolean;
  google: GoogleConfig | null;
  /** Development only: sign in as any existing user without Google. */
  devLogin: boolean;
};

export const AuthEnvSchema = z.object({
  APP_ORIGIN: z.url().default('http://localhost:5173'),
  AUTH_COOKIE_SECRET: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z
      .string()
      .refine((v) => Buffer.from(v, 'base64').length >= 32, 'At least 32 bytes, base64-encoded')
      .optional(),
  ),
  GOOGLE_CLIENT_ID: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  GOOGLE_CLIENT_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().optional()),
  GOOGLE_REDIRECT_URI: z.preprocess((v) => (v === '' ? undefined : v), z.url().optional()),
  DEV_LOGIN: z.enum(['true', 'false']).optional(),
});

/**
 * Builds the auth settings. Production refuses to start without Google sign-in and a cookie
 * secret, or with the development login on.
 */
export function authConfigFromEnv(
  env: z.infer<typeof AuthEnvSchema>,
  nodeEnv = process.env.NODE_ENV,
): AuthConfig {
  const production = nodeEnv === 'production';
  const appOrigin = env.APP_ORIGIN.replace(/\/$/, '');
  const google =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? {
          clientId: env.GOOGLE_CLIENT_ID,
          clientSecret: env.GOOGLE_CLIENT_SECRET,
          redirectUri: env.GOOGLE_REDIRECT_URI ?? `${appOrigin}/api/auth/google/callback`,
        }
      : null;
  const devLogin = !production && env.DEV_LOGIN !== 'false';
  if (production) {
    const problems = [
      !google && 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required',
      !env.AUTH_COOKIE_SECRET && 'AUTH_COOKIE_SECRET is required',
      env.DEV_LOGIN === 'true' && 'DEV_LOGIN must be off',
      !appOrigin.startsWith('https://') && 'APP_ORIGIN must be https',
    ].filter(Boolean);
    if (problems.length)
      throw new Error(`Sign-in is not configured:\n  - ${problems.join('\n  - ')}`);
  }
  return {
    appOrigin,
    // Without a configured secret (development), a per-process key: sign-ins in progress end on
    // restart, nothing else.
    cookieKey: env.AUTH_COOKIE_SECRET
      ? Buffer.from(env.AUTH_COOKIE_SECRET, 'base64')
      : randomBytes(32),
    secureCookies: appOrigin.startsWith('https://'),
    google,
    devLogin,
  };
}

/** For tests and tools that build the app without env: development defaults. */
export const devAuthConfig = (over: Partial<AuthConfig> = {}): AuthConfig => ({
  appOrigin: 'http://localhost:5173',
  cookieKey: randomBytes(32),
  secureCookies: false,
  google: null,
  devLogin: true,
  ...over,
});
