/**
 * Stage runner. Each pipeline stage is its own BullMQ job; when a stage finishes,
 * it enqueues the next one. Rules that keep runs safe to resume:
 *
 * 1. A stage's result is written to Postgres before the next stage is enqueued.
 * 2. Completed or skipped stages never run again; a re-delivered job just moves on.
 * 3. A failing stage only touches its own status, so earlier results stay intact.
 * 4. Stage handlers must be idempotent (same input → same artefact keys), because a
 *    worker crash between "handler done" and "result saved" re-runs the handler.
 */
import type { Prisma, PrismaClient, Submission } from '@codelens/db';
import { aiBlockedReason } from './ai-allowed';
import {
  enqueueStage,
  redisConnection,
  type EvaluationQueue,
  type Logger,
  type Storage,
} from '@codelens/server';
import {
  artefactKeys,
  EvaluationJobSchema,
  isStageDone,
  nextStage,
  QUEUE_NAMES,
  StageStatusMapSchema,
  type ArtefactKeys,
  type EvaluationJob,
  type Finding,
  type PipelineModule,
  type StageName,
  type StageStatus,
} from '@codelens/shared';
import { UnrecoverableError, Worker, type Job } from 'bullmq';

export type StageContext = {
  evaluationId: string;
  orgId: string;
  stage: StageName;
  attempt: number;
  submission: Submission;
  /** Why AI must not see this submission (org setting, minors), or null. */
  aiBlocked: string | null;
  keys: ArtefactKeys;
  storage: Storage;
  log: Logger;
  /** Replaces this module's findings for the evaluation (idempotent on re-runs). */
  saveFindings: (module: PipelineModule, findings: Finding[]) => Promise<void>;
  /** Replaces the evaluation's feature map: features and the endpoints they own (M6). */
  saveFeatureMap: (features: FeatureRecord[]) => Promise<void>;
  /** Replaces the evaluation's viva questions (M8); its sessions, answers and grades go with them. */
  saveVivaQuestions: (questions: VivaQuestionRecord[]) => Promise<void>;
  /** Whether the project ran, and the root cause when it didn't (M4). */
  saveRunResult: (result: 'running' | 'partial' | 'failed', cause: string | null) => Promise<void>;
  /**
   * Records the commit a URL submission was cloned at when none was pinned, so the report and
   * lists say what was graded and later runs of the submission grade the same code (M1).
   */
  saveSourceCommit: (commitSha: string) => Promise<void>;
};

export type VivaQuestionRecord = {
  position: number;
  kind: 'what' | 'why' | 'what_if';
  difficulty: 'easy' | 'medium' | 'hard';
  question: string;
  expectedAnswer: string;
  codeRef: { file: string; line: number; endLine: number };
  context: string;
  code: string;
};

export type EndpointRecord = {
  method: string;
  path: string;
  handlerRef: { file: string; line?: number };
  status: 'passed' | 'failed' | 'not_executed';
  statusDetail: string | null;
  latencyMs: number | null;
};

export type FeatureRecord = {
  name: string;
  description: string | null;
  /** The page the feature starts from (path, component, file). */
  pageRef: { path: string; component: string; file: string | null; line: number | null } | null;
  models: string[];
  status: 'worked' | 'failed' | 'not_tested';
  endpoints: EndpointRecord[];
};

export type StageOutcome =
  | {
      status: 'completed';
      /** Object-storage keys written, by name. A `manifest` key is also saved on the evaluation. */
      artefacts?: Record<string, string>;
      /** End the run early (e.g. unsupported stack): later stages are skipped with this reason. */
      stopPipeline?: string;
    }
  | { status: 'skipped'; reason: string };

export type StageHandler = (ctx: StageContext) => Promise<StageOutcome>;
export type StageHandlers = Record<StageName, StageHandler>;

export type PipelineDeps = {
  prisma: PrismaClient;
  storage: Storage;
  /** Used to enqueue the next stage. */
  queue: EvaluationQueue;
  logger: Logger;
  /** Looked up on every job, so tests can swap a handler at runtime. */
  handlers: StageHandlers;
  /** Called once an evaluation completes or finally fails, e.g. to delete its work folder. */
  onFinished?: (evaluationId: string) => Promise<void>;
};

const MAX_ERROR_LENGTH = 2000;

/** Merges one stage's status into the JSON column atomically, plus optional evaluation fields. */
async function saveStageStatus(
  prisma: PrismaClient,
  evaluationId: string,
  stage: StageName,
  status: StageStatus,
  evaluation?: Prisma.EvaluationUpdateInput,
) {
  await prisma.$transaction([
    prisma.$executeRaw`
      UPDATE "Evaluation"
      SET "stageStatuses" = "stageStatuses" || jsonb_build_object(${stage}::text, ${JSON.stringify(status)}::jsonb)
      WHERE id = ${evaluationId}`,
    ...(evaluation
      ? [prisma.evaluation.update({ where: { id: evaluationId }, data: evaluation })]
      : []),
  ]);
}

async function finished(deps: PipelineDeps, evaluationId: string, log: Logger) {
  try {
    await deps.onFinished?.(evaluationId);
  } catch (err) {
    log.warn({ err }, 'cleanup after evaluation failed');
  }
}

async function complete(deps: PipelineDeps, evaluationId: string, log: Logger) {
  const evaluation = await deps.prisma.evaluation.update({
    where: { id: evaluationId },
    data: { status: 'completed', finishedAt: new Date() },
  });
  const durationMs = evaluation.startedAt
    ? evaluation.finishedAt!.getTime() - evaluation.startedAt.getTime()
    : null;
  log.info({ durationMs }, 'evaluation completed');
  await finished(deps, evaluationId, log);
}

/** Enqueue the next stage, or mark the evaluation completed after the last one. */
async function advance(deps: PipelineDeps, job: EvaluationJob, log: Logger) {
  const next = nextStage(job.stage);
  if (next) {
    await enqueueStage(deps.queue, { ...job, stage: next });
    return;
  }
  await complete(deps, job.evaluationId, log);
}

/** Marks every stage after `stage` as skipped with `reason`, then completes the evaluation. */
async function stopEarly(deps: PipelineDeps, job: EvaluationJob, reason: string, log: Logger) {
  for (let s = nextStage(job.stage); s; s = nextStage(s)) {
    await saveStageStatus(deps.prisma, job.evaluationId, s, { status: 'skipped', reason });
  }
  log.info({ reason }, 'pipeline stopped early');
  await complete(deps, job.evaluationId, log);
}

export async function processStageJob(deps: PipelineDeps, job: Job<EvaluationJob>) {
  const parsed = EvaluationJobSchema.safeParse(job.data);
  // A malformed job (ids end up in folder paths) never gets better on retry.
  if (!parsed.success) throw new UnrecoverableError(`Invalid job: ${parsed.error.message}`);
  const data = parsed.data;
  const { evaluationId, stage } = data;
  const log = deps.logger.child({ evaluationId, stage, jobId: job.id });

  const evaluation = await deps.prisma.evaluation.findUnique({
    where: { id: evaluationId },
    include: { submission: true },
  });
  if (!evaluation) {
    log.warn('evaluation no longer exists; dropping job');
    return;
  }
  if (evaluation.status === 'cancelled') {
    log.info('evaluation cancelled; dropping job');
    return;
  }

  const statuses = StageStatusMapSchema.parse(evaluation.stageStatuses);
  if (isStageDone(statuses[stage])) {
    log.info('stage already finished; moving on');
    await advance(deps, data, log);
    return;
  }

  const attempt = job.attemptsMade + 1;
  const startedAt = new Date();
  await saveStageStatus(
    deps.prisma,
    evaluationId,
    stage,
    { status: 'running', startedAt: startedAt.toISOString(), attempt },
    { status: 'running', stage, startedAt: evaluation.startedAt ?? startedAt, finishedAt: null },
  );
  log.info({ attempt }, 'stage started');

  const handler = deps.handlers[stage];
  let stopReason: string | undefined;
  try {
    const outcome = await handler({
      evaluationId,
      orgId: evaluation.submission.orgId,
      stage,
      attempt,
      submission: evaluation.submission,
      aiBlocked: await aiBlockedReason(deps.prisma, evaluation.submission),
      keys: artefactKeys(evaluation.submission.orgId, evaluationId),
      storage: deps.storage,
      log,
      saveFindings: async (module, findings) => {
        await deps.prisma.$transaction([
          deps.prisma.finding.deleteMany({ where: { evaluationId, module } }),
          deps.prisma.finding.createMany({
            data: findings.map((f) => ({
              evaluationId,
              module,
              category: f.category,
              severity: f.severity,
              title: f.title.slice(0, 500),
              detail: f.detail.slice(0, 5000),
              evidence: f.evidence,
              source: f.source,
              ruleId: f.ruleId ?? null,
            })),
          }),
        ]);
      },
      saveSourceCommit: async (commitSha) => {
        // Never replaces a commit the evaluator pinned.
        await deps.prisma.submission.updateMany({
          where: { id: evaluation.submission.id, commitSha: null },
          data: { commitSha },
        });
      },
      saveRunResult: async (result, cause) => {
        await deps.prisma.evaluation.update({
          where: { id: evaluationId },
          data: {
            runResult: result === 'partial' ? 'partially_running' : result,
            failureReason: cause?.slice(0, 1000) ?? null,
          },
        });
      },
      saveVivaQuestions: async (questions) => {
        await deps.prisma.$transaction([
          deps.prisma.vivaSession.deleteMany({ where: { evaluationId } }),
          deps.prisma.vivaQuestion.deleteMany({ where: { evaluationId } }),
          deps.prisma.vivaQuestion.createMany({
            data: questions.map((q) => ({
              evaluationId,
              position: q.position,
              kind: q.kind,
              difficulty: q.difficulty,
              question: q.question.slice(0, 1000),
              expectedAnswer: q.expectedAnswer.slice(0, 3000),
              codeRef: q.codeRef,
              context: q.context.slice(0, 1000),
              code: q.code.slice(0, 20_000),
            })),
          }),
        ]);
      },
      saveFeatureMap: async (features) => {
        await deps.prisma.$transaction([
          deps.prisma.endpoint.deleteMany({ where: { evaluationId } }),
          deps.prisma.feature.deleteMany({ where: { evaluationId } }),
          ...features.map((f) =>
            deps.prisma.feature.create({
              data: {
                evaluationId,
                name: f.name.slice(0, 200),
                description: f.description?.slice(0, 2000) ?? null,
                pageRef: f.pageRef ?? undefined,
                models: f.models,
                status: f.status,
                endpoints: {
                  create: f.endpoints.map((e) => ({
                    evaluationId,
                    method: e.method,
                    path: e.path.slice(0, 1000),
                    handlerRef: e.handlerRef,
                    status: e.status,
                    statusDetail: e.statusDetail?.slice(0, 1000) ?? null,
                    latencyMs: e.latencyMs,
                  })),
                },
              },
            }),
          ),
        ]);
      },
    });
    const finishedAt = new Date();
    const timing = {
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
    };
    const status: StageStatus =
      outcome.status === 'completed'
        ? { status: 'completed', ...timing, artefacts: outcome.artefacts ?? {} }
        : { status: 'skipped', reason: outcome.reason, ...timing };

    const manifestKey = outcome.status === 'completed' ? outcome.artefacts?.manifest : undefined;
    await saveStageStatus(
      deps.prisma,
      evaluationId,
      stage,
      status,
      manifestKey ? { manifestKey } : undefined,
    );
    log.info({ durationMs: timing.durationMs, outcome: outcome.status }, 'stage finished');
    if (outcome.status === 'completed') stopReason = outcome.stopPipeline;
  } catch (err) {
    const finishedAt = new Date();
    const durationMs = finishedAt.getTime() - startedAt.getTime();
    const message = (err instanceof Error ? err.message : String(err)).slice(0, MAX_ERROR_LENGTH);
    // UnrecoverableError (e.g. repo not found, too big) skips BullMQ's retries.
    const finalAttempt = err instanceof UnrecoverableError || attempt >= (job.opts.attempts ?? 1);
    log.error({ err, attempt, finalAttempt, durationMs }, 'stage failed');

    if (finalAttempt) {
      await saveStageStatus(
        deps.prisma,
        evaluationId,
        stage,
        {
          status: 'failed',
          error: message || 'Unknown error',
          attempt,
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs,
        },
        { status: 'failed', finishedAt },
      );
      await finished(deps, evaluationId, log);
    }
    throw err; // lets BullMQ retry, or mark the job failed on the last attempt
  }

  if (stopReason) await stopEarly(deps, data, stopReason, log);
  else await advance(deps, data, log);
}

/** Stage jobs one worker process runs at once (sandboxes are capped separately). */
export const DEFAULT_WORKER_CONCURRENCY = 4;

export function createPipelineWorker(opts: {
  deps: PipelineDeps;
  redisUrl: string;
  prefix: string;
  concurrency?: number;
}) {
  return new Worker<EvaluationJob, void, StageName>(
    QUEUE_NAMES.evaluations,
    (job) => processStageJob(opts.deps, job),
    {
      connection: redisConnection(opts.redisUrl),
      prefix: opts.prefix,
      concurrency: opts.concurrency ?? DEFAULT_WORKER_CONCURRENCY,
    },
  );
}
