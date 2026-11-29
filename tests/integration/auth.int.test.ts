/**
 * Google sign-in end to end with Google faked (real RS256-signed ID tokens from a test key):
 * who gets in, what a session cookie does, and what is refused.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { devAuthConfig } from '@codelens/api/auth/config';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const run = randomUUID().slice(0, 8);
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({
  redisUrl: env.REDIS_URL,
  prefix: `test-${run}`,
  attempts: 1,
});

const CLIENT_ID = 'test-client.apps.googleusercontent.com';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };

/** What the fake Google puts in the next ID token. */
let next: Record<string, unknown> = {};
let lastNonce = '';

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
function idToken(claims: Record<string, unknown>) {
  const head = b64({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' });
  const body = b64(claims);
  const sig = sign('RSA-SHA256', Buffer.from(`${head}.${body}`), privateKey).toString('base64url');
  return `${head}.${body}.${sig}`;
}

const fakeGoogle = async (input: string | URL | Request) => {
  const url = String(input);
  if (url.startsWith('https://www.googleapis.com/oauth2/v3/certs')) {
    return new Response(JSON.stringify({ keys: [jwk] }));
  }
  if (url === 'https://oauth2.googleapis.com/token') {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      iss: 'https://accounts.google.com',
      aud: CLIENT_ID,
      iat: now,
      exp: now + 600,
      nonce: lastNonce,
      email_verified: true,
      ...next,
    };
    return new Response(JSON.stringify({ id_token: idToken(claims) }));
  }
  return new Response('not found', { status: 404 });
};

const auth = devAuthConfig({
  google: {
    clientId: CLIENT_ID,
    clientSecret: 'secret',
    redirectUri: 'http://localhost:5173/api/auth/google/callback',
    fetch: fakeGoogle as typeof fetch,
  },
});
const app = createApp({ prisma, queue, storage, logger, orgId, auth });
const noDevLogin = createApp({
  prisma,
  queue,
  storage,
  logger,
  orgId,
  auth: devAuthConfig({ devLogin: false }),
});

const cookieOf = (res: request.Response, name: string) =>
  ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .find((c) => c.startsWith(`${name}=`))
    ?.split(';')[0];

/** Runs the whole redirect dance and returns the final redirect and session cookie. */
async function googleSignIn(claims: Record<string, unknown>, tamper?: { state?: string }) {
  next = claims;
  const start = await request(app).get('/auth/google').expect(302);
  const location = new URL(String(start.headers.location));
  expect(location.origin + location.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(location.searchParams.get('code_challenge_method')).toBe('S256');
  expect(location.searchParams.get('scope')).toBe('openid email profile');
  lastNonce = location.searchParams.get('nonce')!;
  const oidc = cookieOf(start, 'codelens_oidc')!;
  const state = tamper?.state ?? location.searchParams.get('state')!;
  const done = await request(app)
    .get(`/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`)
    .set('Cookie', oidc)
    .expect(302);
  return { location: done.headers.location as string, session: cookieOf(done, 'codelens_session') };
}

const email = (who: string) => `${who}-${run}@college.test`;
const created: string[] = [];

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email: { endsWith: `-${run}@college.test` } } });
  await prisma.invite.deleteMany({ where: { email: { endsWith: `-${run}@college.test` } } });
  await prisma.submission.deleteMany({ where: { id: { in: created } } });
  await queue.close();
  storage.destroy();
});

describe('Google sign-in', () => {
  it('lets an invited email in with the invited role, and /auth/me knows them', async () => {
    await prisma.invite.create({
      data: {
        orgId,
        email: email('faculty'),
        role: 'evaluator',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const { location, session } = await googleSignIn({
      sub: `sub-faculty-${run}`,
      email: email('Faculty').replace('Faculty', 'faculty').toUpperCase(),
      name: 'Dr Faculty',
    });
    expect(location).toBe('http://localhost:5173/');
    expect(session).toBeDefined();
    const me = await request(app).get('/auth/me').set('Cookie', session!).expect(200);
    expect(me.body).toMatchObject({ email: email('faculty'), role: 'evaluator', orgId });
    const invite = await prisma.invite.findFirstOrThrow({ where: { email: email('faculty') } });
    expect(invite.acceptedAt).not.toBeNull();
    const audit = await prisma.auditLog.findFirst({
      where: { actorId: me.body.id, action: 'auth.signed_in' },
    });
    expect(audit).not.toBeNull();

    // The same Google account signs in again by its subject id.
    const again = await googleSignIn({ sub: `sub-faculty-${run}`, email: email('faculty') });
    expect(again.session).toBeDefined();
  });

  it('refuses someone with no invite and creates nobody', async () => {
    const { location, session } = await googleSignIn({
      sub: `sub-x-${run}`,
      email: email('stranger'),
    });
    expect(location).toBe('http://localhost:5173/sign-in?error=not_invited');
    expect(session).toBeUndefined();
    expect(await prisma.user.findFirst({ where: { email: email('stranger') } })).toBeNull();
  });

  it('signs a student in by the email the college recorded on a submission', async () => {
    const s = await prisma.submission.create({
      data: {
        orgId,
        submitterName: 'Student',
        studentRef: email('student'),
        source: 'url',
        repoUrl: 'https://github.com/s/s',
      },
    });
    created.push(s.id);
    const { session } = await googleSignIn({ sub: `sub-student-${run}`, email: email('student') });
    const me = await request(app).get('/auth/me').set('Cookie', session!).expect(200);
    expect(me.body.role).toBe('student');
  });

  it('refuses a forged state, a wrong nonce, another app and unverified emails', async () => {
    await prisma.invite.create({
      data: {
        orgId,
        email: email('x'),
        role: 'evaluator',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const base = { sub: `sub-x2-${run}`, email: email('x') };
    expect((await googleSignIn(base, { state: 'forged' })).location).toContain('error=google');
    expect((await googleSignIn({ ...base, nonce: 'other' })).location).toContain('error=google');
    expect((await googleSignIn({ ...base, aud: 'other-app' })).location).toContain('error=google');
    expect((await googleSignIn({ ...base, email_verified: false })).location).toContain(
      'error=google',
    );
    expect(await prisma.user.findFirst({ where: { email: email('x') } })).toBeNull();
  });

  it('refuses a callback without the sign-in cookie', async () => {
    const res = await request(app).get('/auth/google/callback?code=abc&state=x').expect(302);
    expect(res.headers.location).toContain('error=expired');
  });
});

describe('sessions', () => {
  it('ends on sign-out, and a made-up cookie is nobody', async () => {
    await request(app).get('/auth/me').set('Cookie', 'codelens_session=made-up').expect(401);
    const login = await request(app)
      .post('/auth/dev-login')
      .send({ email: 'admin@codelens.local' })
      .expect(204);
    const session = cookieOf(login, 'codelens_session')!;
    expect(String(login.headers['set-cookie'])).toMatch(/HttpOnly/);
    await request(app).get('/auth/me').set('Cookie', session).expect(200);
    await request(app).post('/auth/logout').set('Cookie', session).expect(204);
    await request(app).get('/auth/me').set('Cookie', session).expect(401);
  });

  it('has no development login when it is turned off', async () => {
    await request(noDevLogin)
      .post('/auth/dev-login')
      .send({ email: 'admin@codelens.local' })
      .expect(404);
    expect((await request(noDevLogin).get('/auth/options')).body).toEqual({
      google: false,
      devLogin: false,
    });
  });
});
