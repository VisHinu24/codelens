/**
 * What every CodeLens service (API, worker) starts with: logger, object storage, the
 * evaluation and viva grading queues, the .env secret box, and a SIGINT/SIGTERM handler that closes them.
 */
import type { ServerEnv } from '@codelens/shared';
import { createLogger } from './logger';
import { createEvaluationQueue, createReportsQueue, createVivaGradingQueue } from './queue';
import { secretBox } from './secrets';
import { createStorage, storageConfigFromEnv } from './storage';

export function createServerContext(service: string, env: ServerEnv) {
  const logger = createLogger(service, { level: env.LOG_LEVEL });
  const storage = createStorage(storageConfigFromEnv(env));
  const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix: env.QUEUE_PREFIX });
  const vivaQueue = createVivaGradingQueue({ redisUrl: env.REDIS_URL, prefix: env.QUEUE_PREFIX });
  const reportsQueue = createReportsQueue({ redisUrl: env.REDIS_URL, prefix: env.QUEUE_PREFIX });
  const secrets = env.ENV_ENCRYPTION_KEY ? secretBox(env.ENV_ENCRYPTION_KEY) : undefined;

  /** On SIGINT/SIGTERM: runs `closeFirst` (in order), then closes the queue and storage, and exits. */
  const onShutdown = (...closeFirst: Array<() => unknown>) => {
    const shutdown = async () => {
      logger.info('shutting down');
      for (const close of closeFirst) await close();
      await queue.close();
      await vivaQueue.close();
      await reportsQueue.close();
      storage.destroy();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  };

  return { logger, storage, queue, vivaQueue, reportsQueue, secrets, onShutdown };
}
