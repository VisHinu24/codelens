/**
 * Who may sign in, decided after Google has verified the email. In order: a known Google
 * account; an existing user with that email (first Google sign-in links it); an open invite; an
 * org that lets its Workspace domain join; a student whose email the college recorded on a
 * submission. Anyone else is refused and no account is created.
 */
import type { PrismaClient, User } from '@codelens/db';
import type { GoogleClaims } from './google';

export type SignInRefusal = 'not_invited' | 'account_conflict' | 'ambiguous_student';
export type SignInResult =
  { ok: true; user: User; joined: string | null } | { ok: false; reason: SignInRefusal };

/** Org settings read at sign-in. */
type OrgSettings = { allowedDomains?: unknown; domainJoin?: unknown };

export async function resolveGoogleUser(
  prisma: PrismaClient,
  claims: GoogleClaims,
  now = new Date(),
): Promise<SignInResult> {
  const invite = await prisma.invite.findFirst({
    where: {
      email: { equals: claims.email, mode: 'insensitive' },
      acceptedAt: null,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    orderBy: { createdAt: 'desc' },
  });

  const known =
    (await prisma.user.findUnique({ where: { googleSub: claims.sub } })) ??
    (await prisma.user.findFirst({
      where: { email: { equals: claims.email, mode: 'insensitive' } },
    }));
  if (known) {
    // Another Google account already owns this user: never move it silently.
    if (known.googleSub && known.googleSub !== claims.sub) {
      return { ok: false, reason: 'account_conflict' };
    }
    // A removed user comes back only through a new invite, with the invite's org and role.
    if (known.removedAt && !invite) return { ok: false, reason: 'not_invited' };
    const [user] = await prisma.$transaction([
      prisma.user.update({
        where: { id: known.id },
        data: {
          googleSub: claims.sub,
          name: known.name ?? claims.name,
          ...(known.removedAt && invite
            ? { removedAt: null, orgId: invite.orgId, role: invite.role }
            : {}),
        },
      }),
      ...(known.removedAt && invite
        ? [prisma.invite.update({ where: { id: invite.id }, data: { acceptedAt: now } })]
        : []),
    ]);
    return { ok: true, user, joined: known.removedAt ? 'invite' : null };
  }

  if (invite) {
    const [user] = await prisma.$transaction([
      prisma.user.create({
        data: {
          orgId: invite.orgId,
          email: claims.email,
          name: claims.name,
          role: invite.role,
          googleSub: claims.sub,
        },
      }),
      prisma.invite.update({ where: { id: invite.id }, data: { acceptedAt: now } }),
    ]);
    return { ok: true, user, joined: 'invite' };
  }

  // The `hd` claim is set by Google for Workspace accounts; an email suffix proves nothing.
  if (claims.hd) {
    const orgs = await prisma.organization.findMany({ select: { id: true, settings: true } });
    const org = orgs.find((o) => {
      const s = (o.settings ?? {}) as OrgSettings;
      return (
        s.domainJoin === true &&
        Array.isArray(s.allowedDomains) &&
        s.allowedDomains.map((d) => String(d).toLowerCase()).includes(claims.hd!)
      );
    });
    if (org) {
      const user = await prisma.user.create({
        data: {
          orgId: org.id,
          email: claims.email,
          name: claims.name,
          role: 'evaluator',
          googleSub: claims.sub,
        },
      });
      return { ok: true, user, joined: 'domain' };
    }
  }

  const submissions = await prisma.submission.findMany({
    where: { studentRef: { equals: claims.email, mode: 'insensitive' } },
    select: { orgId: true },
    distinct: ['orgId'],
  });
  if (submissions.length > 1) return { ok: false, reason: 'ambiguous_student' };
  if (submissions.length === 1) {
    const user = await prisma.user.create({
      data: {
        orgId: submissions[0]!.orgId,
        email: claims.email,
        name: claims.name,
        role: 'student',
        googleSub: claims.sub,
      },
    });
    return { ok: true, user, joined: 'student' };
  }

  return { ok: false, reason: 'not_invited' };
}
