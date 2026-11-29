/**
 * Audit entries written from routes: always the signed-in user's org and the user as actor.
 * Entries are append-only (a database trigger refuses edits and deletes).
 */
import type { Prisma, PrismaClient } from '@codelens/db';
import { currentAuth, currentOrg } from './auth/policy';

export type AuditEntry = {
  action: string;
  target?: string | null;
  evaluationId?: string | null;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  note?: string | null;
  /** Small snapshot that stays readable if the evaluation is deleted. */
  subject?: Prisma.InputJsonValue;
};

export const auditData = (e: AuditEntry): Prisma.AuditLogUncheckedCreateInput => ({
  orgId: currentOrg(),
  actorId: currentAuth().userId,
  action: e.action,
  target: e.target ?? null,
  evaluationId: e.evaluationId ?? null,
  ...(e.before !== undefined ? { before: e.before } : {}),
  ...(e.after !== undefined ? { after: e.after } : {}),
  note: e.note ?? null,
  ...(e.subject !== undefined ? { subject: e.subject } : {}),
});

export const audit = (prisma: PrismaClient, e: AuditEntry) =>
  prisma.auditLog.create({ data: auditData(e) });

/** A report view counts once per user per report per 30 minutes, so reloads don't flood the log. */
export const VIEW_WINDOW_MS = 30 * 60 * 1000;

export async function recordView(prisma: PrismaClient, evaluationId: string, audience: string) {
  const { userId } = currentAuth();
  const recent = await prisma.auditLog.findFirst({
    where: {
      action: 'report.viewed',
      actorId: userId,
      evaluationId,
      createdAt: { gt: new Date(Date.now() - VIEW_WINDOW_MS) },
    },
    select: { id: true },
  });
  if (recent) return;
  const submission = await prisma.submission.findFirst({
    where: { evaluations: { some: { id: evaluationId } } },
    select: { submitterName: true },
  });
  await audit(prisma, {
    action: 'report.viewed',
    evaluationId,
    after: { audience },
    subject: { evaluationId, submitterName: submission?.submitterName ?? null },
  });
}
