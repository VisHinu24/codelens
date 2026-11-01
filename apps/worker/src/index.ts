import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, QUEUE_NAMES, ServerEnvSchema } from '@codelens/shared';
import { z } from 'zod';
import { createPipelineWorker } from './pipeline';
import { stubHandlers } from './stages';

const env = parseEnv(
  ServerEnvSchema.extend({
    SANDBOX_RUNTIME: z.enum(['runsc', 'runc']).default('runc'),
    WORKER_CONCURRENCY: z.coerce.number().int().positive().default(4),
  }),
  process.env,
);

const logger = createLogger('worker', { level: env.LOG_LEVEL });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix: env.QUEUE_PREFIX });

const worker = createPipelineWorker({
  deps: { prisma, storage, queue, logger, handlers: stubHandlers },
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
    },
    'worker ready',
  ),
);
worker.on('error', (err) => logger.error({ err }, 'worker error'));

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
