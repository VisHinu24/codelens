import type { PrismaClient, UserRole } from '@codelens/db';
import type { RequestHandler } from 'express';
import { parseCookies } from './cookies';
import { findSession, SESSION_COOKIE } from './sessions';

/** Who is making the request; set by `loadSession` when the session cookie is valid. */
export type AuthContext = {
  userId: string;
  orgId: string;
  role: UserRole;
  email: string;
  sessionId: string;
};

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

/** Reads the session cookie on every request. It never rejects: routes decide what they need. */
export const loadSession =
  (prisma: PrismaClient): RequestHandler =>
  async (req, _res, next) => {
    try {
      const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
      const found = await findSession(prisma, token);
      if (found) {
        req.auth = {
          userId: found.user.id,
          orgId: found.user.orgId,
          role: found.user.role,
          email: found.user.email,
          sessionId: found.sessionId,
        };
      }
      next();
    } catch (err) {
      next(err);
    }
  };
