/**
 * `/auth/*`: Google sign-in, the current user, sign-out, and (development only) signing in as
 * any existing user. These routes are public by design; everything they hand out is a session.
 */
import type { PrismaClient, User } from '@codelens/db';
import type { Logger } from '@codelens/server';
import { DevLoginSchema, type AuthOptions, type AuthUser } from '@codelens/shared';
import { Router, type Request, type Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { HttpError } from '../errors';
import type { AuthConfig } from './config';
import { clearCookie, parseCookies, serializeCookie, signValue, unsignValue } from './cookies';
import {
  authorizationUrl,
  exchangeCode,
  GoogleSignInError,
  pkce,
  randomToken,
  verifyIdToken,
} from './google';
import { createSession, revokeSession, SESSION_COOKIE, SESSION_MAX_MS } from './sessions';
import { resolveGoogleUser } from './signin';

const OIDC_COOKIE = 'codelens_oidc';
const OIDC_TTL_SEC = 10 * 60;

type OidcState = { state: string; nonce: string; verifier: string; at: number };

const same = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function authRouter(deps: { prisma: PrismaClient; logger: Logger; auth: AuthConfig }) {
  const { prisma, logger, auth } = deps;
  const router = Router();

  async function startSession(req: Request, res: Response, user: User, method: string) {
    const { token } = await createSession(prisma, user.id, {
      ip: req.ip,
      userAgent: req.get('user-agent'),
    });
    await prisma.auditLog.create({
      data: { orgId: user.orgId, actorId: user.id, action: 'auth.signed_in', after: { method } },
    });
    res.append(
      'Set-Cookie',
      serializeCookie(SESSION_COOKIE, token, {
        secure: auth.secureCookies,
        maxAgeSec: SESSION_MAX_MS / 1000,
      }),
    );
  }

  const failTo = (res: Response, reason: string) =>
    res.redirect(302, `${auth.appOrigin}/sign-in?error=${encodeURIComponent(reason)}`);

  router.get('/options', (_req, res) => {
    const body: AuthOptions = { google: !!auth.google, devLogin: auth.devLogin };
    res.json(body);
  });

  router.get('/me', async (req, res) => {
    if (!req.auth) throw new HttpError(401, 'unauthenticated', 'Sign in to continue');
    const user = await prisma.user.findUniqueOrThrow({
      where: { id: req.auth.userId },
      include: { org: { select: { name: true } } },
    });
    const body: AuthUser = {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      orgId: user.orgId,
      orgName: user.org.name,
    };
    res.json(body);
  });

  router.post('/logout', async (req, res) => {
    if (req.auth) await revokeSession(prisma, req.auth.sessionId);
    res.append('Set-Cookie', clearCookie(SESSION_COOKIE, auth.secureCookies));
    res.status(204).end();
  });

  router.get('/google', (_req, res) => {
    if (!auth.google) {
      throw new HttpError(404, 'google_not_configured', 'Google sign-in is not configured');
    }
    const { verifier, challenge } = pkce();
    const s: OidcState = { state: randomToken(), nonce: randomToken(), verifier, at: Date.now() };
    const value = signValue(Buffer.from(JSON.stringify(s)).toString('base64url'), auth.cookieKey);
    res.append(
      'Set-Cookie',
      serializeCookie(OIDC_COOKIE, value, { secure: auth.secureCookies, maxAgeSec: OIDC_TTL_SEC }),
    );
    res.redirect(302, authorizationUrl(auth.google, { ...s, challenge }));
  });

  router.get('/google/callback', async (req, res) => {
    if (!auth.google) {
      throw new HttpError(404, 'google_not_configured', 'Google sign-in is not configured');
    }
    res.append('Set-Cookie', clearCookie(OIDC_COOKIE, auth.secureCookies));
    const raw = unsignValue(parseCookies(req.headers.cookie)[OIDC_COOKIE], auth.cookieKey);
    const code = typeof req.query.code === 'string' ? req.query.code : null;
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!raw) return failTo(res, 'expired');
    const saved = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as OidcState;
    if (Date.now() - saved.at > OIDC_TTL_SEC * 1000) return failTo(res, 'expired');
    // The state ties this callback to the browser that started the sign-in (no login CSRF).
    if (!code || !same(state, saved.state)) return failTo(res, 'google');

    try {
      const idToken = await exchangeCode(auth.google, code, saved.verifier);
      const claims = await verifyIdToken(auth.google, idToken, saved.nonce);
      const result = await resolveGoogleUser(prisma, claims);
      if (!result.ok) {
        logger.info({ reason: result.reason }, 'google sign-in refused');
        return failTo(res, result.reason);
      }
      await startSession(
        req,
        res,
        result.user,
        result.joined ? `google:${result.joined}` : 'google',
      );
      res.redirect(302, `${auth.appOrigin}/`);
    } catch (err) {
      if (!(err instanceof GoogleSignInError)) throw err;
      logger.warn({ err: err.message }, 'google sign-in failed');
      failTo(res, 'google');
    }
  });

  if (auth.devLogin) {
    router.get('/dev-users', async (_req, res) => {
      const users = await prisma.user.findMany({
        where: { removedAt: null },
        select: { email: true, name: true, role: true, org: { select: { name: true } } },
        orderBy: [{ role: 'asc' }, { email: 'asc' }],
        take: 50,
      });
      res.json({ users: users.map((u) => ({ ...u, org: u.org.name })) });
    });

    router.post('/dev-login', async (req, res) => {
      const { email } = DevLoginSchema.parse(req.body);
      const user = await prisma.user.findFirst({
        where: { email: { equals: email, mode: 'insensitive' }, removedAt: null },
      });
      if (!user) throw new HttpError(404, 'not_found', 'No user with that email');
      await startSession(req, res, user, 'dev');
      res.status(204).end();
    });
  }

  return router;
}
