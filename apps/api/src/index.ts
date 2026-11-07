import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  secretBox,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { z } from 'zod';
import { createApp } from './app';

const env = parseEnv(
  ServerEnvSchema.extend({ API_PORT: z.coerce.number().int().default(4000) }),
  process.env,
);

const logger = createLogger('api', { level: env.LOG_LEVEL });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix: env.QUEUE_PREFIX });

const secrets = env.ENV_ENCRYPTION_KEY ? secretBox(env.ENV_ENCRYPTION_KEY) : undefined;
if (!secrets) logger.warn('ENV_ENCRYPTION_KEY is not set: evaluator .env values will be refused');

const app = createApp({ prisma, queue, storage, logger, secrets, orgId: env.DEFAULT_ORG_ID });

const server = app.listen(env.API_PORT, () => {
  logger.info({ port: env.API_PORT }, `API listening on http://localhost:${env.API_PORT}`);
});

const shutdown = async () => {
  logger.info('shutting down');
  server.close();
  await queue.close();
  storage.destroy();
  await prisma.$disconnect();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
