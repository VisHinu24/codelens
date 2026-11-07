import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  secretBox,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, QUEUE_NAMES, ServerEnvSchema } from '@codelens/shared';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createIngestStage, evaluationWorkDir } from './ingest';
import { createStaticAnalysisStage } from './static-analysis';
import { reapSandboxes, sandboxConfigFromEnv, sandboxLimiter } from '@codelens/sandbox';
import { createRuntimeStage } from './runtime';
import { createSetupStage } from './setup';
import { createPipelineWorker, type StageHandlers } from './pipeline';
import { stubHandlers } from './stages';

const env = parseEnv(
  ServerEnvSchema.extend({
    SANDBOX_RUNTIME: z.enum(['runsc', 'runc']).default('runc'),
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
    /** Where projects are cloned/unzipped while they're evaluated. */
    WORK_DIR: z.string().default(join(tmpdir(), 'codelens-work')),
    /** Sandboxes this worker runs at once (a laptop fits one or two; each may use 4 GB). */
    SANDBOX_MAX_CONCURRENT: z.coerce.number().int().positive().default(1),
  }),
  process.env,
);

const logger = createLogger('worker', { level: env.LOG_LEVEL });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix: env.QUEUE_PREFIX });

const sandbox = sandboxConfigFromEnv(process.env);
const limiter = sandboxLimiter(env.SANDBOX_MAX_CONCURRENT);
const secrets = env.ENV_ENCRYPTION_KEY ? secretBox(env.ENV_ENCRYPTION_KEY) : undefined;

// Real stages replace stubs phase by phase.
const handlers: StageHandlers = {
  ...stubHandlers,
  ingest: createIngestStage({ workRoot: env.WORK_DIR }),
  static_analysis: createStaticAnalysisStage({ workRoot: env.WORK_DIR }),
  setup: createSetupStage({ workRoot: env.WORK_DIR, sandbox, limiter }),
  runtime: createRuntimeStage({ workRoot: env.WORK_DIR, sandbox, limiter, secrets }),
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
      sandboxRuntime: env.SANDBOX_RUNTIME,
      concurrency: env.WORKER_CONCURRENCY,
      workDir: env.WORK_DIR,
    },
    'worker ready',
  ),
);
worker.on('error', (err) => logger.error({ err }, 'worker error'));

// Crash safety: remove sandboxes a previous (crashed) worker left behind, now and every 5 minutes.
const reap = () =>
  reapSandboxes(sandbox.docker)
    .then((removed) => removed.length && logger.warn({ removed }, 'removed expired sandboxes'))
    .catch((err) => logger.warn({ err }, 'sandbox reaper failed'));
void reap();
setInterval(reap, 5 * 60_000).unref();

const shutdown = async () => {
  logger.info('shutting down');
  await worker.close();
  await queue.close();
  storage.destroy();
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
