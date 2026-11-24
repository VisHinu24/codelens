/**
 * Server-side sessions: an opaque random token in an HttpOnly cookie, only its hash in the
 * database, so a session can be revoked and a database leak doesn't sign anyone in.
 */
import type { PrismaClient, User } from '@codelens/db';
import { createHash, randomBytes } from 'node:crypto';

export const SESSION_COOKIE = 'codelens_session';
/** Signed out after 12 hours without a request, and after 7 days in any case. */
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;
export const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** lastSeenAt is written at most this often, not on every request. */
const TOUCH_MS = 5 * 60 * 1000;

export const hashSessionToken = (token: string) => createHash('sha256').update(token).digest('hex');

export async function createSession(
  prisma: PrismaClient,
  userId: string,
  meta: { ip?: string | null; userAgent?: string | null } = {},
) {
  const token = randomBytes(32).toString('base64url');
  const expiresAt = new Date(Date.now() + SESSION_MAX_MS);
  await prisma.session.create({
    data: {
      userId,
      tokenHash: hashSessionToken(token),
      expiresAt,
      ip: meta.ip?.slice(0, 64) ?? null,
      userAgent: meta.userAgent?.slice(0, 300) ?? null,
    },
  });
  return { token, expiresAt };
}

/** The live session for a token and its user, or null; keeps lastSeenAt roughly current. */
export async function findSession(
  prisma: PrismaClient,
  token: string | undefined,
): Promise<{ sessionId: string; user: User } | null> {
  if (!token || token.length > 100) return null;
  const now = Date.now();
  const session = await prisma.session.findUnique({
    where: { tokenHash: hashSessionToken(token) },
    include: { user: true },
  });
  if (
    !session ||
    session.revokedAt ||
    session.user.removedAt ||
    session.expiresAt.getTime() <= now ||
    session.lastSeenAt.getTime() <= now - SESSION_IDLE_MS
  ) {
    return null;
  }
  if (session.lastSeenAt.getTime() < now - TOUCH_MS) {
    await prisma.session.update({ where: { id: session.id }, data: { lastSeenAt: new Date(now) } });
  }
  return { sessionId: session.id, user: session.user };
}

export async function revokeSession(prisma: PrismaClient, sessionId: string) {
  await prisma.session.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/** On removal or a role change: every browser that user is signed in on is signed out. */
export async function revokeUserSessions(prisma: PrismaClient, userId: string) {
  await prisma.session.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}
