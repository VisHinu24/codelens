import { EvaluationJobSchema, parseEnv, QUEUE_NAMES, ServerEnvSchema } from '@codelens/shared';
import { Worker } from 'bullmq';
import { z } from 'zod';

const env = parseEnv(
  ServerEnvSchema.extend({ SANDBOX_RUNTIME: z.enum(['runsc', 'runc']).default('runc') }),
  process.env,
);

const connection = { url: env.REDIS_URL };

const worker = new Worker(
  QUEUE_NAMES.evaluations,
  async (job) => {
    const data = EvaluationJobSchema.parse(job.data);
    // The stage pipeline is built in Phase 1; for now just prove the contract round-trips.
    console.log(`Received evaluation ${data.evaluationId} at stage ${data.stage}`);
  },
  { connection, concurrency: 2 },
);

worker.on('ready', () =>
  console.log(
    `CodeLens worker ready (queue: ${QUEUE_NAMES.evaluations}, sandbox runtime: ${env.SANDBOX_RUNTIME})`,
  ),
);
worker.on('failed', (job, err) => console.error(`Job ${job?.id} failed:`, err.message));

const shutdown = async () => {
  await worker.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
