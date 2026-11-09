/**
 * Re-run with new .env values: a new evaluation that reuses this one's ingest, static analysis
 * and install (their stage results, findings and stored artefacts are copied over) and starts
 * again from runtime. Kept out of the HTTP route so it can be tested without Express.
 */
import type { Prisma, PrismaClient } from '@codelens/db';
import type { Storage } from '@codelens/server';
import {
  artefactKeys,
  modulesOfStages,
  REUSED_ON_ENV_RERUN,
  type StageStatusMap,
} from '@codelens/shared';

/** The first stage a re-run executes. */
export const ENV_RERUN_FROM = 'runtime' as const;

/** True when every stage a re-run reuses has completed. */
export const canRerunWithEnv = (statuses: StageStatusMap) =>
  REUSED_ON_ENV_RERUN.every((s) => statuses[s]?.status === 'completed');

export async function createEnvRerun(
  deps: { prisma: PrismaClient; storage: Storage; orgId: string },
  original: { id: string; submissionId: string; statuses: StageStatusMap },
  sealed: { envSealed?: string; envKeys?: string[] },
) {
  const { prisma, storage, orgId } = deps;
  const reused: StageStatusMap = Object.fromEntries(
    REUSED_ON_ENV_RERUN.map((s) => [s, original.statuses[s]]),
  );

  const rerun = await prisma.$transaction(async (tx) => {
    await tx.submission.update({
      where: { id: original.submissionId },
      data: { envSealed: sealed.envSealed ?? null, envKeys: sealed.envKeys ?? [] },
    });
    const created = await tx.evaluation.create({
      data: {
        submissionId: original.submissionId,
        status: 'queued',
        stage: ENV_RERUN_FROM,
        stageStatuses: reused as Prisma.InputJsonValue,
        rerunOfId: original.id,
      },
    });
    const findings = await tx.finding.findMany({
      where: { evaluationId: original.id, module: { in: modulesOfStages(REUSED_ON_ENV_RERUN) } },
    });
    await tx.finding.createMany({
      data: findings.map(({ id: _id, evaluationId: _e, createdAt: _c, ...f }) => ({
        ...f,
        evaluationId: created.id,
        evidence: f.evidence as Prisma.InputJsonValue,
      })),
    });
    return created;
  });

  // Later stages read these by their own evaluation's keys.
  const from = artefactKeys(orgId, original.id);
  const to = artefactKeys(orgId, rerun.id);
  for (const [a, b] of [
    [from.manifest, to.manifest],
    [from.setupFile('result.json'), to.setupFile('result.json')],
    [from.setupFile('evidence.json'), to.setupFile('evidence.json')],
  ] as const) {
    if (await storage.exists(a)) await storage.putJson(b, await storage.getJson(a));
  }
  await prisma.evaluation.update({ where: { id: rerun.id }, data: { manifestKey: to.manifest } });
  return rerun;
}
