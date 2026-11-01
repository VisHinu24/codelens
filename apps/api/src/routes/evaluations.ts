import type { Evaluation, PrismaClient, Submission } from '@codelens/db';
import {
  enqueueStage,
  requeueStage,
  type EvaluationQueue,
  type Logger,
  type Storage,
} from '@codelens/server';
import {
  CreateUrlEvaluationSchema,
  CreateZipEvaluationFieldsSchema,
  EvaluationIdParamsSchema,
  firstUnfinishedStage,
  MAX_ZIP_BYTES,
  STAGES,
  StageStatusMapSchema,
  submissionZipKey,
  type EvaluationView,
  type StageName,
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
};

type SubmissionFields = {
  source: 'url' | 'zip';
  submitterName: string;
  cohortId?: string;
  repoUrl?: string;
  branch?: string;
  commitSha?: string;
  zipKey?: string;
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
    },
  };
}

export function evaluationsRouter(deps: EvaluationRouteDeps) {
  const { prisma, queue, storage, orgId } = deps;
  const router = Router();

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

  return router;
}
