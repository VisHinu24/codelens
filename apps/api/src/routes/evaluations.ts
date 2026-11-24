import type { Evaluation, Prisma, PrismaClient, Submission } from '@codelens/db';
import { weightsProblem } from '@codelens/scoring';
import {
  enqueueStage,
  requeueStage,
  type EvaluationQueue,
  type Logger,
  type SecretBox,
  type Storage,
} from '@codelens/server';
import {
  CreateUrlEvaluationSchema,
  CreateZipEvaluationFieldsSchema,
  DEFAULT_RUBRIC,
  EvaluationIdParamsSchema,
  firstUnfinishedStage,
  ListEvaluationsQuerySchema,
  MAX_ZIP_BYTES,
  RubricThresholdsSchema,
  SetEvaluationEnvSchema,
  STAGES,
  StageStatusMapSchema,
  submissionZipKey,
  type EnvValues,
  type EvaluationList,
  type EvaluationListItem,
  type EvaluationView,
  type StageName,
  type UpdateRubricSchema,
} from '@codelens/shared';
import { Router, type Request, type Response } from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { canRerunWithEnv, createEnvRerun, ENV_RERUN_FROM } from '../env-rerun';
import type { z } from 'zod';
import { HttpError } from '../errors';
import { currentAuth, currentOrg, policy, withAuth } from '../auth/policy';
import { cohortScope, evaluationScope, submissionScope } from '../auth/scope';
import { audit } from '../audit';
import { deleteEvaluations, deleteSubmissions } from '@codelens/report';
import { customRubric } from '../rubrics';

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

/** The fields a list row and the full view share. */
function summaryOf(evaluation: Evaluation) {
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
    runResult: evaluation.runResult,
    score:
      evaluation.scoreTotal !== null && evaluation.scoreBand
        ? {
            total: evaluation.scoreTotal,
            band: evaluation.scoreBand,
            redFlags:
              (evaluation.scoreSummary as { redFlags?: unknown[] } | null)?.redFlags?.length ?? 0,
          }
        : null,
  };
}

function toListItem(evaluation: Evaluation & { submission: Submission }): EvaluationListItem {
  const statuses = StageStatusMapSchema.parse(evaluation.stageStatuses);
  const { submission } = evaluation;
  return {
    ...summaryOf(evaluation),
    stages: STAGES.map((name) => ({ name, state: statuses[name]?.status ?? 'pending' })),
    submission: {
      id: submission.id,
      submitterName: submission.submitterName,
      source: submission.source,
      repoUrl: submission.repoUrl,
      branch: submission.branch,
      commitSha: submission.commitSha,
      cohortId: submission.cohortId,
    },
  };
}

function toView(evaluation: Evaluation & { submission: Submission }): EvaluationView {
  const statuses = StageStatusMapSchema.parse(evaluation.stageStatuses);
  const { submission } = evaluation;
  return {
    ...summaryOf(evaluation),
    failureReason: evaluation.failureReason,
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
  const { prisma, queue, storage } = deps;
  const router = Router();

  /** Encrypted values + key names for the submission row, or nothing when none were given. */
  async function sealEnv(env: EnvValues | undefined) {
    if (!env || !Object.keys(env).length) return {};
    if (!deps.secrets) {
      throw new HttpError(
        503,
        'env_unavailable',
        'This server cannot store .env values (ENV_ENCRYPTION_KEY is not set)',
      );
    }
    return { envSealed: await deps.secrets.seal(env), envKeys: Object.keys(env).sort() };
  }

  async function assertCohort(cohortId: string | undefined) {
    if (!cohortId) return;
    // Evaluators can only submit into cohorts they belong to.
    const cohort = await prisma.cohort.findFirst({ where: { id: cohortId, ...cohortScope() } });
    if (!cohort) throw new HttpError(400, 'unknown_cohort', 'Cohort not found');
  }

  /** Queues `stage`; if the queue is down, marks the evaluation failed and answers 503. */
  async function enqueueOrFail(evaluationId: string, stage: StageName, what: string) {
    try {
      await enqueueStage(queue, { evaluationId, orgId: currentOrg(), stage });
    } catch (err) {
      deps.logger.error({ err, evaluationId }, `failed to enqueue ${what}`);
      await prisma.evaluation.update({
        where: { id: evaluationId },
        data: { status: 'failed', finishedAt: new Date() },
      });
      throw new HttpError(503, 'queue_unavailable', `Could not queue the ${what}; try again`);
    }
  }

  /**
   * The rubric row for weights given at submission. Refused before anything is stored or queued.
   * Thresholds not given come from the rubric this evaluation would otherwise have used.
   */
  async function submittedRubric(
    input: z.output<typeof UpdateRubricSchema> | undefined,
    cohortId: string | undefined,
  ) {
    if (!input) return null;
    const problem = weightsProblem(input.weights);
    if (problem) throw new HttpError(400, 'invalid_weights', problem);
    let thresholds = input.thresholds;
    if (!thresholds) {
      const cohort = cohortId
        ? await prisma.cohort.findFirst({
            where: { id: cohortId, orgId: currentOrg() },
            select: { rubric: true },
          })
        : null;
      const inherited =
        cohort?.rubric ??
        (await prisma.rubric.findFirst({
          where: { orgId: currentOrg(), isDefault: true },
          orderBy: { version: 'desc' },
        }));
      const parsed = RubricThresholdsSchema.safeParse(inherited?.thresholds);
      thresholds = parsed.success ? parsed.data : DEFAULT_RUBRIC.thresholds;
    }
    const { rubric, weights } = await customRubric(prisma, currentOrg(), input.weights, thresholds);
    return { id: rubric.id, name: rubric.name, version: rubric.version, weights };
  }

  /** Creates Submission + Evaluation in one transaction, then enqueues the first stage. */
  async function createAndEnqueue(
    res: Response,
    submission: SubmissionFields,
    rubric: Awaited<ReturnType<typeof submittedRubric>> = null,
  ) {
    // One nested write: atomic, and it holds no interactive transaction open under load.
    const created = await prisma.submission.create({
      data: {
        ...submission,
        orgId: currentOrg(),
        createdById: currentAuth().userId,
        evaluations: {
          create: {
            status: 'queued',
            stage: 'ingest',
            rubricId: rubric?.id ?? null,
            ...(rubric
              ? {
                  auditLogs: {
                    create: {
                      orgId: currentOrg(),
                      actorId: currentAuth().userId,
                      action: 'score.rubric_set_at_submission',
                      target: 'rubric',
                      after: {
                        name: rubric.name,
                        version: rubric.version,
                        weights: rubric.weights,
                      },
                    },
                  },
                }
              : {}),
          },
        },
      },
      include: { evaluations: true },
    });
    const evaluation = created.evaluations[0]!;
    await audit(prisma, {
      action: 'evaluation.created',
      evaluationId: evaluation.id,
      after: { source: submission.source, cohortId: submission.cohortId ?? null },
      subject: { evaluationId: evaluation.id, submitterName: submission.submitterName },
    });

    await enqueueOrFail(evaluation.id, 'ingest', 'evaluation');

    res
      .status(202)
      .location(`/evaluations/${evaluation.id}`)
      .json({ id: evaluation.id, status: evaluation.status, submissionId: created.id });
  }

  async function createFromUrl(req: Request, res: Response) {
    const body = CreateUrlEvaluationSchema.parse(req.body ?? {});
    await assertCohort(body.cohortId);
    const sealed = await sealEnv(body.env);
    const rubric = await submittedRubric(body.rubric, body.cohortId);
    await createAndEnqueue(
      res,
      {
        source: 'url',
        repoUrl: body.repoUrl,
        branch: body.branch,
        commitSha: body.commitSha,
        submitterName: body.submitterName,
        cohortId: body.cohortId,
        ...sealed,
      },
      rubric,
    );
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
      const sealed = await sealEnv(fields.env);
      const rubric = await submittedRubric(fields.rubric, fields.cohortId);

      const zipKey = submissionZipKey(currentOrg(), randomUUID());
      await storage.upload(zipKey, createReadStream(file.path), 'application/zip');
      await createAndEnqueue(
        res,
        {
          source: 'zip',
          zipKey,
          submitterName: fields.submitterName,
          cohortId: fields.cohortId,
          ...sealed,
        },
        rubric,
      );
    } finally {
      if (file) await unlink(file.path).catch(() => {});
    }
  }

  router.post('/', policy('evaluation.create'), async (req, res, next) => {
    if (req.is('multipart/form-data')) {
      // The upload finishes in a stream callback, outside this request's context: carry it over.
      const auth = currentAuth();
      upload.single('file')(req, res, (err?: unknown) => {
        if (err) return next(err);
        withAuth(auth, () => createFromZip(req, res)).catch(next);
      });
      return;
    }
    await createFromUrl(req, res);
  });

  /** This org's evaluations, newest first. */
  router.get('/', policy('evaluation.read'), async (req, res) => {
    const { status, cohortId, q, limit, cursor } = ListEvaluationsQuerySchema.parse(req.query);
    const search: Prisma.SubmissionWhereInput = q
      ? {
          OR: [
            { submitterName: { contains: q, mode: 'insensitive' } },
            { repoUrl: { contains: q, mode: 'insensitive' } },
            { commitSha: { startsWith: q, mode: 'insensitive' } },
          ],
        }
      : {};
    const rows = await prisma.evaluation.findMany({
      where: {
        ...(status ? { status } : {}),
        // Search has its own OR, so the visibility filter is combined with AND.
        submission: { AND: [submissionScope(), cohortId ? { cohortId } : {}, search] },
      },
      include: { submission: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    const body: EvaluationList = {
      items: page.map(toListItem),
      nextCursor: rows.length > limit ? page[page.length - 1]!.id : null,
    };
    res.json(body);
  });

  async function findEvaluation(id: string) {
    const evaluation = await prisma.evaluation.findFirst({
      where: evaluationScope(id),
      include: { submission: true },
    });
    if (!evaluation) throw new HttpError(404, 'not_found', 'Evaluation not found');
    return evaluation;
  }

  router.get('/:id', policy('evaluation.read'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    res.json(toView(await findEvaluation(id)));
  });

  /** Resumes a failed evaluation from the stage that failed; finished stages are kept. */
  router.post('/:id/retry', policy('evaluation.create'), async (req, res) => {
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
    await requeueStage(queue, { evaluationId: id, orgId: currentOrg(), stage });
    res.status(202).json({ id, status: 'queued', resumeFrom: stage });
  });

  /** Deletes the evaluation and its stored files; the submission goes with its last one. */
  router.delete('/:id', policy('evaluation.delete'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const evaluation = await findEvaluation(id);
    if (evaluation.status === 'queued' || evaluation.status === 'running') {
      throw new HttpError(409, 'busy', 'Wait for the evaluation to finish before deleting it');
    }
    await audit(prisma, {
      action: 'evaluation.deleted',
      evaluationId: id,
      subject: { evaluationId: id, submitterName: evaluation.submission.submitterName },
    });
    const others = await prisma.evaluation.count({
      where: { submissionId: evaluation.submissionId, id: { not: id } },
    });
    const result = others
      ? await deleteEvaluations({ prisma, storage }, [id])
      : await deleteSubmissions({ prisma, storage }, [evaluation.submissionId]);
    res.json(result);
  });
  /**
   * Supplies (or replaces) real .env values and re-runs only runtime and API testing: a new
   * evaluation reuses this one's ingest, static analysis and install results.
   */
  router.put('/:id/env', policy('evaluation.create'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const { env } = SetEvaluationEnvSchema.parse(req.body ?? {});
    const evaluation = await findEvaluation(id);
    if (evaluation.status === 'queued' || evaluation.status === 'running') {
      throw new HttpError(409, 'busy', 'Wait for the evaluation to finish before re-running it');
    }
    if (evaluation.sourcePurgedAt) {
      throw new HttpError(
        409,
        'source_removed',
        'The source was removed under the retention setting; submit the project again',
      );
    }
    const statuses = StageStatusMapSchema.parse(evaluation.stageStatuses);
    if (!canRerunWithEnv(statuses)) {
      throw new HttpError(
        409,
        'not_rerunnable',
        'Ingest, static analysis and install must have completed to re-run with new values',
      );
    }
    const sealed = await sealEnv(env);
    const rerun = await createEnvRerun(
      { prisma, storage, orgId: currentOrg() },
      { id, submissionId: evaluation.submissionId, rubricId: evaluation.rubricId, statuses },
      sealed,
    );
    // Names only: values never reach logs or the audit trail.
    await audit(prisma, {
      action: 'env.set',
      evaluationId: rerun.id,
      target: id,
      after: { keys: Object.keys(env).sort() },
      subject: { evaluationId: rerun.id, submitterName: evaluation.submission.submitterName },
    });
    await enqueueOrFail(rerun.id, ENV_RERUN_FROM, 're-run');
    res
      .status(202)
      .location(`/evaluations/${rerun.id}`)
      .json({
        id: rerun.id,
        status: 'queued',
        rerunOf: id,
        resumeFrom: ENV_RERUN_FROM,
        envKeys: sealed.envKeys ?? [],
      });
  });

  return router;
}
