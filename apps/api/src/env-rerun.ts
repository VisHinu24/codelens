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
  type ArtefactKeys,
  type StageStatusMap,
} from '@codelens/shared';

/** The first stage a re-run executes. */
export const ENV_RERUN_FROM = 'runtime' as const;

/** True when every stage a re-run reuses has completed. */
export const canRerunWithEnv = (statuses: StageStatusMap) =>
  REUSED_ON_ENV_RERUN.every((s) => statuses[s]?.status === 'completed');

/**
 * Copies what the reused stages stored into the re-run's folder, because later stages read it by
 * their own evaluation's keys. Returns the reused statuses with their artefacts at the new keys.
 */
async function copyReusedArtefacts(
  storage: Storage,
  reused: StageStatusMap,
  from: ArtefactKeys,
  to: ArtefactKeys,
) {
  const keys = new Set([
    from.manifest,
    from.setupFile('result.json'),
    from.setupFile('evidence.json'),
    ...Object.values(reused).flatMap((s) =>
      s?.status === 'completed' ? Object.values(s.artefacts) : [],
    ),
  ]);
  const copied = new Map<string, string>();
  await Promise.all(
    [...keys]
      .filter((key) => key.startsWith(`${from.root}/`))
      .map(async (key) => {
        if (!(await storage.exists(key))) return;
        copied.set(key, await storage.copy(key, `${to.root}${key.slice(from.root.length)}`));
      }),
  );
  return Object.fromEntries(
    Object.entries(reused).map(([stage, s]) => [
      stage,
      s?.status === 'completed'
        ? {
            ...s,
            artefacts: Object.fromEntries(
              Object.entries(s.artefacts).map(([name, key]) => [name, copied.get(key) ?? key]),
            ),
          }
        : s,
    ]),
  ) as StageStatusMap;
}

export async function createEnvRerun(
  deps: { prisma: PrismaClient; storage: Storage; orgId: string },
  original: {
    id: string;
    submissionId: string;
    rubricId: string | null;
    statuses: StageStatusMap;
  },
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
        rubricId: original.rubricId,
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

  const from = artefactKeys(orgId, original.id);
  const to = artefactKeys(orgId, rerun.id);
  try {
    const stageStatuses = await copyReusedArtefacts(storage, reused, from, to);
    await prisma.evaluation.update({
      where: { id: rerun.id },
      data: { manifestKey: to.manifest, stageStatuses: stageStatuses as Prisma.InputJsonValue },
    });
  } catch (err) {
    // Nothing is queued yet, so without this the re-run would show as queued forever.
    await prisma.evaluation.update({
      where: { id: rerun.id },
      data: { status: 'failed', finishedAt: new Date() },
    });
    throw err;
  }
  return rerun;
}
