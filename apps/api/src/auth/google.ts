/**
 * Google sign-in over OpenID Connect: authorization code flow with PKCE, a state value and a
 * nonce. The ID token is verified here (signature from Google's published keys, issuer,
 * audience, expiry, nonce); scopes are `openid email profile` only.
 */
import {
  createHash,
  createPublicKey,
  randomBytes,
  verify as verifySignature,
  type JsonWebKey,
  type KeyObject,
} from 'node:crypto';

export type GoogleConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** Tests replace Google with this. */
  fetch?: typeof fetch;
};

export type GoogleClaims = {
  sub: string;
  email: string;
  name: string | null;
  /** Workspace domain, only present for Workspace accounts. */
  hd: string | null;
};

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const JWKS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const CLOCK_SKEW_SEC = 60;
const KEYS_TTL_MS = 60 * 60 * 1000;

const b64url = (b: Buffer) => b.toString('base64url');
export const randomToken = () => b64url(randomBytes(32));

/** PKCE: the code can only be exchanged by whoever started the sign-in. */
export function pkce() {
  const verifier = randomToken();
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

export function authorizationUrl(
  cfg: GoogleConfig,
  p: { state: string; nonce: string; challenge: string },
) {
  const url = new URL(AUTH_URL);
  url.search = new URLSearchParams({
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    response_type: 'code',
    scope: 'openid email profile',
    state: p.state,
    nonce: p.nonce,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
    prompt: 'select_account',
  }).toString();
  return url.toString();
}

export class GoogleSignInError extends Error {}

export async function exchangeCode(cfg: GoogleConfig, code: string, verifier: string) {
  const res = await (cfg.fetch ?? fetch)(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      code,
      code_verifier: verifier,
      grant_type: 'authorization_code',
      redirect_uri: cfg.redirectUri,
    }).toString(),
  });
  if (!res.ok) throw new GoogleSignInError(`Google refused the sign-in code (${res.status})`);
  const body = (await res.json()) as { id_token?: unknown };
  if (typeof body.id_token !== 'string') throw new GoogleSignInError('Google sent no ID token');
  return body.id_token;
}

type Jwk = JsonWebKey & { kid?: string };
const keyCache = new WeakMap<GoogleConfig, { at: number; keys: Map<string, KeyObject> }>();

async function signingKey(cfg: GoogleConfig, kid: string): Promise<KeyObject> {
  const cached = keyCache.get(cfg);
  if (cached && Date.now() - cached.at < KEYS_TTL_MS && cached.keys.has(kid)) {
    return cached.keys.get(kid)!;
  }
  // Unknown key id or stale cache: Google rotates keys, so fetch the current set.
  const res = await (cfg.fetch ?? fetch)(JWKS_URL);
  if (!res.ok) throw new GoogleSignInError("Could not fetch Google's signing keys");
  const { keys } = (await res.json()) as { keys: Jwk[] };
  const map = new Map<string, KeyObject>();
  for (const k of keys) if (k.kid) map.set(k.kid, createPublicKey({ key: k, format: 'jwk' }));
  keyCache.set(cfg, { at: Date.now(), keys: map });
  const key = map.get(kid);
  if (!key) throw new GoogleSignInError('The ID token was signed with an unknown key');
  return key;
}

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

export async function verifyIdToken(
  cfg: GoogleConfig,
  idToken: string,
  nonce: string,
): Promise<GoogleClaims> {
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new GoogleSignInError('Malformed ID token');
  const [h, p, s] = parts as [string, string, string];
  const header = decode(h) as { alg?: string; kid?: string };
  if (header.alg !== 'RS256' || !header.kid) throw new GoogleSignInError('Unexpected token type');
  const ok = verifySignature(
    'RSA-SHA256',
    Buffer.from(`${h}.${p}`),
    await signingKey(cfg, header.kid),
    Buffer.from(s, 'base64url'),
  );
  if (!ok) throw new GoogleSignInError('The ID token signature is invalid');

  const c = decode(p) as Record<string, unknown>;
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(c.aud) ? c.aud : [c.aud];
  if (!ISSUERS.includes(String(c.iss))) throw new GoogleSignInError('Wrong issuer');
  if (!aud.includes(cfg.clientId)) throw new GoogleSignInError('Token is for another app');
  if (typeof c.exp !== 'number' || c.exp < now - CLOCK_SKEW_SEC)
    throw new GoogleSignInError('Token expired');
  if (c.nonce !== nonce) throw new GoogleSignInError('Nonce mismatch');
  if (c.email_verified !== true && c.email_verified !== 'true')
    throw new GoogleSignInError('The Google account email is not verified');
  if (typeof c.sub !== 'string' || typeof c.email !== 'string')
    throw new GoogleSignInError('Token has no subject or email');
  return {
    sub: c.sub,
    email: c.email.toLowerCase(),
    name: typeof c.name === 'string' ? c.name.slice(0, 200) : null,
    hd: typeof c.hd === 'string' ? c.hd.toLowerCase() : null,
  };
}
