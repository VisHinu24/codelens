/**
 * Source retention and deletion (Phase 15).
 *
 * Source and what is derived from it go after the org's window (`sourceRetentionDays`, from
 * the run's finish): the uploaded zip, the AST index, static outputs other than the report and
 * its evidence, the numbered code kept for viva grading, and the AI cache for that commit.
 * Reports, scores, findings, short masked evidence snippets, logs and traces stay until
 * someone deletes the evaluation. Deleting removes rows and every stored file.
 */
import type { PrismaClient } from '@codelens/db';
import type { Storage } from '@codelens/server';
import { aiCachePrefix, artefactKeys, readOrgSettings } from '@codelens/shared';

type Deps = { prisma: PrismaClient; storage: Storage };

/** Static outputs the report reads; the rest of `static/` is source-derived. */
const KEEP_STATIC = new Set(['report.json', 'evidence.json']);
const DAY_MS = 24 * 60 * 60 * 1000;

async function deletePrefix(storage: Storage, prefix: string, keep?: (key: string) => boolean) {
  let n = 0;
  for (const key of await storage.list(prefix)) {
    if (keep?.(key)) continue;
    await storage.delete(key);
    n++;
  }
  return n;
}

export type PurgeResult = { files: number; zip: boolean; vivaCode: number; complete: boolean };

/**
 * Removes one evaluation's source. Idempotent. Viva code stays while a viva link is still
 * usable and ungraded (grading reads it); the evaluation then counts as purged only once a
 * later run clears it too.
 */
export async function purgeSource(
  deps: Deps,
  evaluationId: string,
  now = new Date(),
): Promise<PurgeResult | null> {
  const { prisma, storage } = deps;
  const e = await prisma.evaluation.findUnique({
    where: { id: evaluationId },
    include: {
      submission: { select: { id: true, orgId: true, zipKey: true, commitSha: true } },
      vivaSessions: { select: { status: true, expiresAt: true } },
    },
  });
  if (!e || e.sourcePurgedAt) return null;
  const orgId = e.submission.orgId;
  const keys = artefactKeys(orgId, e.id);

  let files = await deletePrefix(storage, keys.astIndexDir);
  files += await deletePrefix(storage, `${keys.root}/static/`, (key) =>
    KEEP_STATIC.has(key.slice(key.lastIndexOf('/') + 1)),
  );
  if (e.submission.commitSha) {
    files += await deletePrefix(storage, `${aiCachePrefix(orgId)}${e.submission.commitSha}/`);
  }
  // The zip belongs to the submission; re-running it after this needs a new upload.
  let zip = false;
  if (e.submission.zipKey) {
    await storage.delete(e.submission.zipKey);
    await prisma.submission.update({ where: { id: e.submission.id }, data: { zipKey: null } });
    zip = true;
  }

  const vivaPending = e.vivaSessions.some(
    (s) => ['created', 'open', 'submitted'].includes(s.status) && s.expiresAt > now,
  );
  let vivaCode = 0;
  if (!vivaPending) {
    vivaCode = (
      await prisma.vivaQuestion.updateMany({
        where: { evaluationId: e.id, code: { not: '' } },
        data: { code: '' },
      })
    ).count;
    await prisma.evaluation.update({ where: { id: e.id }, data: { sourcePurgedAt: now } });
  }
  return { files, zip, vivaCode, complete: !vivaPending };
}

export type SweepCounts = { evaluations: number; files: number; zips: number; vivaCode: number };

/** The daily job: every org's finished evaluations past their window. One audit entry per org. */
export async function retentionSweep(deps: Deps, now = new Date(), batch = 500) {
  const { prisma } = deps;
  const out: Record<string, SweepCounts> = {};
  const orgs = await prisma.organization.findMany({ select: { id: true, settings: true } });
  for (const org of orgs) {
    const days = readOrgSettings(org.settings).sourceRetentionDays;
    const due = await prisma.evaluation.findMany({
      where: {
        sourcePurgedAt: null,
        status: { in: ['completed', 'failed', 'cancelled'] },
        finishedAt: { lte: new Date(now.getTime() - days * DAY_MS) },
        submission: { orgId: org.id },
      },
      select: { id: true },
      orderBy: { finishedAt: 'asc' },
      take: batch,
    });
    const counts: SweepCounts = { evaluations: 0, files: 0, zips: 0, vivaCode: 0 };
    for (const { id } of due) {
      const r = await purgeSource(deps, id, now);
      if (!r) continue;
      if (r.complete) counts.evaluations++;
      counts.files += r.files;
      counts.zips += r.zip ? 1 : 0;
      counts.vivaCode += r.vivaCode;
    }
    if (counts.evaluations || counts.files || counts.zips) {
      await prisma.auditLog.create({
        data: {
          orgId: org.id,
          action: 'retention.purged',
          after: { ...counts, retentionDays: days },
        },
      });
    }
    out[org.id] = counts;
  }
  return out;
}

/** Deletes evaluations: their rows (audit entries stay, unlinked) and every stored file. */
export async function deleteEvaluations(deps: Deps, evaluationIds: string[]) {
  const { prisma, storage } = deps;
  const rows = await prisma.evaluation.findMany({
    where: { id: { in: evaluationIds } },
    select: { id: true, submission: { select: { orgId: true } } },
  });
  let files = 0;
  for (const r of rows) {
    files += await deletePrefix(storage, `${artefactKeys(r.submission.orgId, r.id).root}/`);
  }
  await prisma.evaluation.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
  return { evaluations: rows.length, files };
}

/** Deletes submissions with all their evaluations and their uploaded zips. */
export async function deleteSubmissions(deps: Deps, submissionIds: string[]) {
  const { prisma, storage } = deps;
  const subs = await prisma.submission.findMany({
    where: { id: { in: submissionIds } },
    select: { id: true, zipKey: true, evaluations: { select: { id: true } } },
  });
  const result = await deleteEvaluations(
    deps,
    subs.flatMap((s) => s.evaluations.map((e) => e.id)),
  );
  for (const s of subs) {
    if (s.zipKey) {
      await storage.delete(s.zipKey);
      result.files++;
    }
  }
  await prisma.submission.deleteMany({ where: { id: { in: subs.map((s) => s.id) } } });
  return { submissions: subs.length, ...result };
}
