import { aiConfigFromEnv } from '@codelens/ai';
import { prisma } from '@codelens/db';
import { reapSandboxes, sandboxConfigFromEnv, sandboxLimiter } from '@codelens/sandbox';
import { createServerContext } from '@codelens/server';
import { parseEnv, QUEUE_NAMES, ServerEnvSchema } from '@codelens/shared';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createApiTestStage } from './api-test';
import { createIngestStage, evaluationWorkDir } from './ingest';
import { queueEvaluationWebhook } from '@codelens/report';
import { createPipelineWorker, DEFAULT_WORKER_CONCURRENCY, type StageHandlers } from './pipeline';
import { createReportsWorker, queueImmediatePurge } from './reports';
import { createRuntimeStage } from './runtime';
import { createReviewStage } from './review';
import { createScoringStage } from './scoring';
import { createSetupStage } from './setup';
import { stubHandlers } from './stages';
import { createStaticAnalysisStage } from './static-analysis';
import { createUnderstandingStage } from './understanding';
import { createVivaGradingWorker, createVivaStage } from './viva';

const env = parseEnv(
  ServerEnvSchema.extend({
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(DEFAULT_WORKER_CONCURRENCY),
    /** Where projects are cloned/unzipped while they're evaluated. */
    WORK_DIR: z.string().default(join(tmpdir(), 'codelens-work')),
    /** Sandboxes this worker runs at once (a laptop fits one or two; each may use 4 GB). */
    SANDBOX_MAX_CONCURRENT: z.coerce.number().int().positive().default(1),
  }),
  process.env,
);

const { logger, storage, queue, reportsQueue, secrets, onShutdown } = createServerContext(
  'worker',
  env,
);

// SANDBOX_RUNTIME, SANDBOX_DOCKER and SANDBOX_DEADLINE_MS are read by the sandbox package.
const sandbox = sandboxConfigFromEnv(process.env);
// Student code under plain Docker isolation is for development only.
if (
  !sandbox.runtime &&
  process.env.NODE_ENV === 'production' &&
  process.env.SANDBOX_ALLOW_RUNC !== 'true'
) {
  throw new Error(
    'SANDBOX_RUNTIME=runc gives student code only Docker isolation. Use runsc (gVisor) in production, or set SANDBOX_ALLOW_RUNC=true to accept the risk.',
  );
}
const limiter = sandboxLimiter(env.SANDBOX_MAX_CONCURRENT);
// AI_PROVIDER / GROQ_API_KEY / ANTHROPIC_API_KEY; without a provider the AI parts are skipped.
const ai = aiConfigFromEnv(process.env);

// Real stages replace stubs phase by phase.
const handlers: StageHandlers = {
  ...stubHandlers,
  ingest: createIngestStage({ workRoot: env.WORK_DIR }),
  static_analysis: createStaticAnalysisStage({ workRoot: env.WORK_DIR }),
  setup: createSetupStage({ workRoot: env.WORK_DIR, sandbox, limiter }),
  runtime: createRuntimeStage({ workRoot: env.WORK_DIR, sandbox, limiter, secrets }),
  api_test: createApiTestStage({ workRoot: env.WORK_DIR }),
  understanding: createUnderstandingStage({ workRoot: env.WORK_DIR, ai }),
  quality_review: createReviewStage({ workRoot: env.WORK_DIR, ai }),
  viva: createVivaStage({ workRoot: env.WORK_DIR, ai }),
  scoring: createScoringStage({ prisma, workRoot: env.WORK_DIR }),
};

const worker = createPipelineWorker({
  deps: {
    prisma,
    storage,
    queue,
    logger,
    handlers,
    // Delete the work folder and any kept sandbox volume once the evaluation is done.
    onFinished: async (evaluationId) => {
      await rm(evaluationWorkDir(env.WORK_DIR, evaluationId), { recursive: true, force: true });
      await reapSandboxes(sandbox.docker, { evaluationId });
      await queueEvaluationWebhook({ prisma, reportsQueue }, evaluationId).catch((err) =>
        logger.warn({ err, evaluationId }, 'could not queue the evaluation webhook'),
      );
      // A retention window of 0 removes the source as soon as the run is done.
      await queueImmediatePurge({ prisma, reportsQueue }, evaluationId).catch((err) =>
        logger.warn({ err, evaluationId }, 'could not queue the source purge'),
      );
    },
  },
  redisUrl: env.REDIS_URL,
  prefix: env.QUEUE_PREFIX,
  concurrency: env.WORKER_CONCURRENCY,
});

worker.on('ready', () =>
  logger.info(
    {
      queue: QUEUE_NAMES.evaluations,
      sandboxRuntime: sandbox.runtime ?? 'runc',
      ai:
        ai.provider === 'none' ? 'off' : `${ai.provider} (${ai.models.small}, ${ai.models.large})`,
      concurrency: env.WORKER_CONCURRENCY,
      workDir: env.WORK_DIR,
    },
    'worker ready',
  ),
);
worker.on('error', (err) => logger.error({ err }, 'worker error'));

// Live viva answers are graded on their own queue, one session at a time.
const vivaWorker = createVivaGradingWorker({
  deps: { prisma, storage, logger, ai },
  redisUrl: env.REDIS_URL,
  prefix: env.QUEUE_PREFIX,
});
vivaWorker.on('failed', (job, err) =>
  logger.warn({ err, vivaSessionId: job?.data.sessionId }, 'viva grading attempt failed'),
);
vivaWorker.on('error', (err) => logger.error({ err }, 'viva worker error'));

// PDFs, cohort re-scores and webhooks.
const reportsWorker = createReportsWorker({
  deps: {
    prisma,
    storage,
    logger,
    reportsQueue,
    secrets,
    chromiumPath: process.env.PDF_CHROMIUM_PATH || undefined,
  },
  redisUrl: env.REDIS_URL,
  prefix: env.QUEUE_PREFIX,
});
reportsWorker.on('failed', (job, err) =>
  logger.warn({ err, reportsJob: job?.data.kind }, 'reports job attempt failed'),
);
reportsWorker.on('error', (err) => logger.error({ err }, 'reports worker error'));

// Source retention: one sweep a day over every org (03:00 server time).
void reportsQueue
  .upsertJobScheduler(
    // The scheduler id is typed as a job name; one daily scheduler named after the job.
    'retention',
    { pattern: '0 3 * * *' },
    { name: 'retention', data: { kind: 'retention' } },
  )
  .catch((err) => logger.error({ err }, 'could not schedule the retention sweep'));

// Crash safety: remove sandboxes a previous (crashed) worker left behind, now and every 5 minutes.
const reap = () =>
  reapSandboxes(sandbox.docker)
    .then((removed) => removed.length && logger.warn({ removed }, 'removed expired sandboxes'))
    .catch((err) => logger.warn({ err }, 'sandbox reaper failed'));
void reap();
setInterval(reap, 5 * 60_000).unref();

onShutdown(
  () => worker.close(),
  () => vivaWorker.close(),
  () => reportsWorker.close(),
  () => prisma.$disconnect(),
);
