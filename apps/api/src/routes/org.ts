/**
 * `/org/*`, admins only: the org's users and invites. Removing a user keeps their row (audit
 * entries still name them) but signs them out everywhere and stops them signing in.
 */
import type { Prisma, PrismaClient } from '@codelens/db';
import { csvCell } from '@codelens/report';
import { USER_ROLES } from '@codelens/shared';
import { Router } from 'express';
import { z } from 'zod';
import { currentAuth, currentOrg, policy } from '../auth/policy';
import { submissionScope } from '../auth/scope';
import { revokeUserSessions } from '../auth/sessions';
import { HttpError } from '../errors';

const INVITE_DAYS = 14;
const AUDIT_CSV_MAX = 10_000;
const IdSchema = z.string().min(1).max(64);
const InviteSchema = z.strictObject({
  email: z.email().max(320),
  role: z.enum(USER_ROLES),
});
const RoleSchema = z.strictObject({ role: z.enum(USER_ROLES) });

export function orgRouter(deps: { prisma: PrismaClient }) {
  const { prisma } = deps;
  const router = Router();

  const audit = (action: string, target: string, after: object) =>
    prisma.auditLog.create({
      data: { orgId: currentOrg(), actorId: currentAuth().userId, action, target, after },
    });

  async function findUser(id: string) {
    const user = await prisma.user.findFirst({
      where: { id, orgId: currentOrg(), removedAt: null },
    });
    if (!user) throw new HttpError(404, 'not_found', 'User not found');
    return user;
  }

  /** The org must always keep one admin who can sign in. */
  async function refuseLastAdmin(userId: string) {
    const others = await prisma.user.count({
      where: { orgId: currentOrg(), role: 'admin', removedAt: null, id: { not: userId } },
    });
    if (!others) throw new HttpError(409, 'last_admin', 'The org needs at least one admin');
  }

  router.get('/users', policy('user.manage'), async (_req, res) => {
    const users = await prisma.user.findMany({
      where: { orgId: currentOrg(), removedAt: null },
      select: { id: true, email: true, name: true, role: true, createdAt: true, googleSub: true },
      orderBy: [{ role: 'asc' }, { email: 'asc' }],
    });
    res.json({
      items: users.map(({ googleSub, ...u }) => ({ ...u, signedInWithGoogle: !!googleSub })),
    });
  });

  router.patch('/users/:id', policy('user.manage'), async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const { role } = RoleSchema.parse(req.body ?? {});
    const user = await findUser(id);
    if (user.id === currentAuth().userId) {
      throw new HttpError(409, 'own_role', 'Ask another admin to change your role');
    }
    if (user.role === 'admin' && role !== 'admin') await refuseLastAdmin(user.id);
    await prisma.$transaction([
      prisma.user.update({ where: { id }, data: { role } }),
      audit('user.role_changed', user.email, { from: user.role, to: role }),
    ]);
    // The old role must not linger in an open browser.
    await revokeUserSessions(prisma, id);
    res.json({ id, role });
  });

  router.delete('/users/:id', policy('user.manage'), async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const user = await findUser(id);
    if (user.id === currentAuth().userId) {
      throw new HttpError(409, 'own_account', 'Ask another admin to remove you');
    }
    if (user.role === 'admin') await refuseLastAdmin(user.id);
    await prisma.$transaction([
      prisma.user.update({ where: { id }, data: { removedAt: new Date() } }),
      prisma.cohortMember.deleteMany({ where: { userId: id } }),
      audit('user.removed', user.email, { role: user.role }),
    ]);
    await revokeUserSessions(prisma, id);
    res.status(204).end();
  });

  router.get('/invites', policy('user.manage'), async (_req, res) => {
    const invites = await prisma.invite.findMany({
      where: { orgId: currentOrg(), acceptedAt: null, revokedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      items: invites.map((i) => ({
        id: i.id,
        email: i.email,
        role: i.role,
        expiresAt: i.expiresAt.toISOString(),
        expired: i.expiresAt <= new Date(),
      })),
    });
  });

  router.post('/invites', policy('user.manage'), async (req, res) => {
    const body = InviteSchema.parse(req.body ?? {});
    const email = body.email.toLowerCase();
    // Emails are unique across CodeLens for V1: one person, one college.
    const existing = await prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
    if (existing && !existing.removedAt) {
      throw new HttpError(409, 'already_user', 'This email already has a CodeLens account');
    }
    const [invite] = await prisma.$transaction([
      prisma.invite.create({
        data: {
          orgId: currentOrg(),
          email,
          role: body.role,
          invitedById: currentAuth().userId,
          expiresAt: new Date(Date.now() + INVITE_DAYS * 86_400_000),
        },
      }),
      audit('user.invited', email, { role: body.role }),
    ]);
    res.status(201).json({
      id: invite.id,
      email: invite.email,
      role: invite.role,
      expiresAt: invite.expiresAt.toISOString(),
      expired: false,
    });
  });

  router.delete('/invites/:id', policy('user.manage'), async (req, res) => {
    const id = IdSchema.parse(req.params.id);
    const { count } = await prisma.invite.updateMany({
      where: { id, orgId: currentOrg(), acceptedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (!count) throw new HttpError(404, 'not_found', 'Invite not found');
    await audit('user.invite_revoked', id, {});
    res.status(204).end();
  });

  // ---- Audit log: admins see the org's entries; evaluators see entries about evaluations they
  // can open, and their own actions.

  const AuditQuerySchema = z.object({
    action: z.string().max(64).optional(),
    actorId: z.string().max(64).optional(),
    evaluationId: z.string().max(64).optional(),
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    cursor: z.string().max(64).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
  });

  function auditWhere(q: z.infer<typeof AuditQuerySchema>): Prisma.AuditLogWhereInput {
    const { orgId, role, userId } = currentAuth();
    const base: Prisma.AuditLogWhereInput = {
      orgId,
      ...(q.action ? { action: q.action } : {}),
      ...(q.actorId ? { actorId: q.actorId } : {}),
      ...(q.evaluationId ? { evaluationId: q.evaluationId } : {}),
      ...(q.from || q.to
        ? {
            createdAt: {
              ...(q.from ? { gte: new Date(q.from) } : {}),
              ...(q.to ? { lte: new Date(q.to) } : {}),
            },
          }
        : {}),
    };
    if (role === 'admin') return base;
    return {
      AND: [base, { OR: [{ actorId: userId }, { evaluation: { submission: submissionScope() } }] }],
    };
  }

  const auditRows = (where: Prisma.AuditLogWhereInput, take: number, cursor?: string) =>
    prisma.auditLog.findMany({
      where,
      include: { actor: { select: { email: true, name: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });

  router.get('/audit', policy('audit.read'), async (req, res) => {
    const q = AuditQuerySchema.parse(req.query);
    const rows = await auditRows(auditWhere(q), q.limit + 1, q.cursor);
    const page = rows.slice(0, q.limit);
    res.json({
      items: page.map((a) => ({
        id: a.id,
        at: a.createdAt.toISOString(),
        action: a.action,
        target: a.target,
        actor: a.actor,
        evaluationId: a.evaluationId,
        subject: a.subject,
        before: a.before,
        after: a.after,
        note: a.note,
      })),
      nextCursor: rows.length > q.limit ? page.at(-1)!.id : null,
    });
  });

  router.get('/audit.csv', policy('audit.read'), async (req, res) => {
    const q = AuditQuerySchema.parse(req.query);
    const rows = await auditRows(auditWhere(q), AUDIT_CSV_MAX);
    const json = (v: unknown) => (v === null || v === undefined ? '' : JSON.stringify(v));
    const lines = [
      ['time', 'action', 'actor', 'target', 'evaluation', 'subject', 'before', 'after', 'note'],
      ...rows.map((a) => [
        a.createdAt.toISOString(),
        a.action,
        a.actor?.email ?? '',
        a.target ?? '',
        a.evaluationId ?? '',
        json(a.subject),
        json(a.before),
        json(a.after),
        a.note ?? '',
      ]),
    ];
    await audit('audit.exported', 'csv', { rows: rows.length });
    res
      .status(200)
      .set({
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': 'attachment; filename="codelens-audit.csv"',
        'cache-control': 'no-store',
      })
      .send(
        `${String.fromCharCode(0xfeff)}${lines.map((l) => l.map(csvCell).join(',')).join('\r\n')}\r\n`,
      );
  });
  return router;
}
