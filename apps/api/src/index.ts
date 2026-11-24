import { prisma } from '@codelens/db';
import { createServerContext } from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { z } from 'zod';
import { createApp } from './app';
import { authConfigFromEnv, AuthEnvSchema } from './auth/config';

const env = parseEnv(
  ServerEnvSchema.extend(AuthEnvSchema.shape).extend({
    API_PORT: z.coerce.number().int().default(4000),
    /** Interface to listen on. There is no login yet (Phase 15), so only this machine by default. */
    API_HOST: z.string().min(1).default('127.0.0.1'),
    /** New evaluations and re-runs per client IP per minute (each can use a sandbox for 30 min). */
    API_WRITE_LIMIT_PER_MIN: z.coerce.number().int().positive().default(20),
    /** Development only: run evaluations on GitHub Actions (gVisor). See .env.example. */
    GITHUB_TOKEN: z.string().optional(),
    GITHUB_REPO: z
      .string()
      .regex(/^[\w.-]+\/[\w.-]+$/, 'owner/name')
      .optional()
      .or(z.literal('')),
    GITHUB_WORKFLOW: z.string().min(1).default('bench-e2e.yml'),
    GITHUB_REF: z.string().min(1).default('main'),
  }),
  process.env,
);

const { logger, storage, queue, vivaQueue, reportsQueue, secrets, onShutdown } =
  createServerContext('api', env);
if (!secrets) logger.warn('ENV_ENCRYPTION_KEY is not set: evaluator .env values will be refused');

const app = createApp({
  prisma,
  queue,
  vivaQueue,
  reportsQueue,
  storage,
  logger,
  secrets,
  orgId: env.DEFAULT_ORG_ID,
  writeLimitPerMinute: env.API_WRITE_LIMIT_PER_MIN,
  auth: authConfigFromEnv(env),
  // Never in production: it imports results from outside this install.
  ...(process.env.NODE_ENV !== 'production' && env.GITHUB_TOKEN && env.GITHUB_REPO
    ? {
        remote: {
          token: env.GITHUB_TOKEN,
          repo: env.GITHUB_REPO,
          workflow: env.GITHUB_WORKFLOW,
          ref: env.GITHUB_REF,
        },
      }
    : {}),
});
if (process.env.NODE_ENV !== 'production' && env.GITHUB_TOKEN && env.GITHUB_REPO) {
  logger.info(
    { repo: env.GITHUB_REPO },
    'remote evaluations on GitHub Actions are on (development)',
  );
}

const server = app.listen(env.API_PORT, env.API_HOST, () => {
  logger.info(
    { host: env.API_HOST, port: env.API_PORT },
    `API listening on http://${env.API_HOST}:${env.API_PORT}`,
  );
});

onShutdown(
  () => server.close(),
  () => prisma.$disconnect(),
);
