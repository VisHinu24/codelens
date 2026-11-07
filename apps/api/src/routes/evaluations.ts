import type { Evaluation, Prisma, PrismaClient, Submission } from '@codelens/db';
import {
  enqueueStage,
  requeueStage,
  type EvaluationQueue,
  type Logger,
  type SecretBox,
  type Storage,
} from '@codelens/server';
import {
  artefactKeys,
  CreateUrlEvaluationSchema,
  CreateZipEvaluationFieldsSchema,
  EvaluationIdParamsSchema,
  firstUnfinishedStage,
  MAX_ZIP_BYTES,
  SetEvaluationEnvSchema,
  STAGES,
  StageStatusMapSchema,
  submissionZipKey,
  type EnvValues,
  type EvaluationView,
  type StageName,
  type StageStatusMap,
} from '@codelens/shared';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { HttpError } from '../errors';

export type EvaluationRouteDeps = {
  prisma: PrismaClient;
  queue: EvaluationQueue;
  storage: Storage;
  logger: Logger;
  /** Until auth (Phase 15), every request belongs to this org. */
  orgId: string;
  /** Encrypts evaluator .env values; without it they're refused. */
  secrets?: SecretBox;
};

/** Stages a re-run with new env values reuses; runtime and API testing run again. */
const REUSED_ON_ENV_RERUN = ['ingest', 'static_analysis', 'setup'] as const;

type SubmissionFields = {
  source: 'url' | 'zip';
  submitterName: string;
  cohortId?: string;
  repoUrl?: string;
  branch?: string;
  commitSha?: string;
  zipKey?: string;
  envSealed?: string;
  envKeys?: string[];
};

const upload = multer({
  storage: multer.diskStorage({
    destination: tmpdir(),
    filename: (_req, _file, cb) => cb(null, `codelens-upload-${randomUUID()}.zip`),
  }),
  limits: { fileSize: MAX_ZIP_BYTES, files: 1, fields: 10 },
  fileFilter: (_req, file, cb) => cb(null, /\.zip$/i.test(file.originalname)),
});

/** Local file header or empty-archive marker. Stops non-zips renamed to .zip. */
async function isZipFile(path: string) {
  const handle = await open(path, 'r');
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4), 0, 4, 0);
    if (bytesRead < 4) return false;
    const sig = buffer.readUInt32LE(0);
    return sig === 0x04034b50 || sig === 0x06054b50;
  } finally {
    await handle.close();
  }
}

function toView(evaluation: Evaluation & { submission: Submission }): EvaluationView {
  const statuses = StageStatusMapSchema.parse(evaluation.stageStatuses);
  const { submission } = evaluation;
  return {
    id: evaluation.id,
    status: evaluation.status,
    stage: (evaluation.stage as StageName | null) ?? null,
    createdAt: evaluation.createdAt.toISOString(),
    startedAt: evaluation.startedAt?.toISOString() ?? null,
    finishedAt: evaluation.finishedAt?.toISOString() ?? null,
    durationMs:
      evaluation.startedAt && evaluation.finishedAt
        ? evaluation.finishedAt.getTime() - evaluation.startedAt.getTime()
        : null,
    rerunOf: evaluation.rerunOfId,
    stages: STAGES.map((name) => {
      const status = statuses[name];
      return status
        ? { name, state: status.status, ...status }
        : { name, state: 'pending' as const };
    }),
    submission: {
      id: submission.id,
      submitterName: submission.submitterName,
      source: submission.source,
      repoUrl: submission.repoUrl,
      branch: submission.branch,
      commitSha: submission.commitSha,
      cohortId: submission.cohortId,
      envKeys: submission.envKeys,
    },
  };
}

export function evaluationsRouter(deps: EvaluationRouteDeps) {
  const { prisma, queue, storage, orgId } = deps;
  const router = Router();

  /** Encrypted values + key names for the submission row, or nothing when none were given. */
  function sealEnv(env: EnvValues | undefined) {
    if (!env || !Object.keys(env).length) return {};
    if (!deps.secrets) {
      throw new HttpError(
        503,
        'env_unavailable',
        'This server cannot store .env values (ENV_ENCRYPTION_KEY is not set)',
      );
    }
    return { envSealed: deps.secrets.seal(env), envKeys: Object.keys(env).sort() };
  }

  async function assertCohort(cohortId: string | undefined) {
    if (!cohortId) return;
    const cohort = await prisma.cohort.findFirst({ where: { id: cohortId, orgId } });
    if (!cohort) throw new HttpError(400, 'unknown_cohort', 'Cohort not found');
  }

  /** Creates Submission + Evaluation in one transaction, then enqueues the first stage. */
  async function createAndEnqueue(res: Response, submission: SubmissionFields) {
    const created = await prisma.submission.create({
      data: {
        ...submission,
        orgId,
        evaluations: { create: { status: 'queued', stage: 'ingest' } },
      },
      include: { evaluations: true },
    });
    const evaluation = created.evaluations[0]!;

    try {
      await enqueueStage(queue, { evaluationId: evaluation.id, orgId, stage: 'ingest' });
    } catch (err) {
      deps.logger.error({ err, evaluationId: evaluation.id }, 'failed to enqueue evaluation');
      await prisma.evaluation.update({
        where: { id: evaluation.id },
        data: { status: 'failed', finishedAt: new Date() },
      });
      throw new HttpError(503, 'queue_unavailable', 'Could not queue the evaluation; try again');
    }

    res
      .status(202)
      .location(`/evaluations/${evaluation.id}`)
      .json({ id: evaluation.id, status: evaluation.status, submissionId: created.id });
  }

  async function createFromUrl(req: Request, res: Response) {
    const body = CreateUrlEvaluationSchema.parse(req.body ?? {});
    await assertCohort(body.cohortId);
    await createAndEnqueue(res, {
      source: 'url',
      repoUrl: body.repoUrl,
      branch: body.branch,
      commitSha: body.commitSha,
      submitterName: body.submitterName,
      cohortId: body.cohortId,
      ...sealEnv(body.env),
    });
  }

  async function createFromZip(req: Request, res: Response) {
    const file = req.file;
    try {
      const fields = CreateZipEvaluationFieldsSchema.parse(req.body ?? {});
      if (!file) throw new HttpError(400, 'missing_file', 'Attach a .zip file in the "file" field');
      if (!(await isZipFile(file.path))) {
        throw new HttpError(400, 'invalid_zip', 'File is not a zip archive');
      }
      await assertCohort(fields.cohortId);

      const zipKey = submissionZipKey(orgId, randomUUID());
      await storage.upload(zipKey, createReadStream(file.path), 'application/zip');
      await createAndEnqueue(res, {
        source: 'zip',
        zipKey,
        submitterName: fields.submitterName,
        cohortId: fields.cohortId,
        ...sealEnv(fields.env),
      });
    } finally {
      if (file) await unlink(file.path).catch(() => {});
    }
  }

  router.post('/', async (req, res, next) => {
    if (req.is('multipart/form-data')) {
      upload.single('file')(req, res, (err?: unknown) => {
        if (err) return next(err);
        createFromZip(req, res).catch(next);
      });
      return;
    }
    await createFromUrl(req, res);
  });

  async function findEvaluation(id: string) {
    const evaluation = await prisma.evaluation.findUnique({
      where: { id },
      include: { submission: true },
    });
    if (!evaluation || evaluation.submission.orgId !== orgId) {
      throw new HttpError(404, 'not_found', 'Evaluation not found');
    }
    return evaluation;
  }

  router.get('/:id', async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    res.json(toView(await findEvaluation(id)));
  });

  /** Resumes a failed evaluation from the stage that failed; finished stages are kept. */
  router.post('/:id/retry', async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const evaluation = await findEvaluation(id);
    if (evaluation.status !== 'failed') {
      throw new HttpError(
        409,
        'not_failed',
        `Only failed evaluations can be retried (status: ${evaluation.status})`,
      );
    }
    const stage = firstUnfinishedStage(StageStatusMapSchema.parse(evaluation.stageStatuses));
    if (!stage) throw new HttpError(409, 'nothing_to_retry', 'Every stage already finished');

    await prisma.evaluation.update({
      where: { id },
      data: { status: 'queued', stage, finishedAt: null },
    });
    await requeueStage(queue, { evaluationId: id, orgId, stage });
    res.status(202).json({ id, status: 'queued', resumeFrom: stage });
  });

  /**
   * Supplies (or replaces) real .env values and re-runs only runtime and API testing: a new
   * evaluation reuses this one's ingest, static analysis and install results.
   */
  router.put('/:id/env', async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const { env } = SetEvaluationEnvSchema.parse(req.body ?? {});
    const evaluation = await findEvaluation(id);
    if (evaluation.status === 'queued' || evaluation.status === 'running') {
      throw new HttpError(409, 'busy', 'Wait for the evaluation to finish before re-running it');
    }
    const statuses = StageStatusMapSchema.parse(evaluation.stageStatuses);
    if (!REUSED_ON_ENV_RERUN.every((s) => statuses[s]?.status === 'completed')) {
      throw new HttpError(
        409,
        'not_rerunnable',
        'Ingest, static analysis and install must have completed to re-run with new values',
      );
    }
    const sealed = sealEnv(env);
    const reused: StageStatusMap = Object.fromEntries(
      REUSED_ON_ENV_RERUN.map((s) => [s, statuses[s]]),
    );

    const rerun = await prisma.$transaction(async (tx) => {
      await tx.submission.update({
        where: { id: evaluation.submissionId },
        data: { envSealed: sealed.envSealed ?? null, envKeys: sealed.envKeys ?? [] },
      });
      const created = await tx.evaluation.create({
        data: {
          submissionId: evaluation.submissionId,
          status: 'queued',
          stage: 'runtime',
          stageStatuses: reused as Prisma.InputJsonValue,
          rerunOfId: id,
        },
      });
      const findings = await tx.finding.findMany({
        where: { evaluationId: id, module: { in: ['M1', 'M2', 'M3'] } },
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
    const from = artefactKeys(orgId, id);
    const to = artefactKeys(orgId, rerun.id);
    for (const [a, b] of [
      [from.manifest, to.manifest],
      [from.setupFile('result.json'), to.setupFile('result.json')],
      [from.setupFile('evidence.json'), to.setupFile('evidence.json')],
    ] as const) {
      if (await storage.exists(a)) await storage.putJson(b, await storage.getJson(a));
    }
    await prisma.evaluation.update({ where: { id: rerun.id }, data: { manifestKey: to.manifest } });

    try {
      await enqueueStage(queue, { evaluationId: rerun.id, orgId, stage: 'runtime' });
    } catch (err) {
      deps.logger.error({ err, evaluationId: rerun.id }, 'failed to enqueue re-run');
      await prisma.evaluation.update({
        where: { id: rerun.id },
        data: { status: 'failed', finishedAt: new Date() },
      });
      throw new HttpError(503, 'queue_unavailable', 'Could not queue the re-run; try again');
    }
    res
      .status(202)
      .location(`/evaluations/${rerun.id}`)
      .json({
        id: rerun.id,
        status: 'queued',
        rerunOf: id,
        resumeFrom: 'runtime',
        envKeys: sealed.envKeys ?? [],
      });
  });

  return router;
}
