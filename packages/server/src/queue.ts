import { QUEUE_NAMES, type EvaluationJob, type StageName } from '@codelens/shared';
import { Queue, type ConnectionOptions } from 'bullmq';

/** Turns a redis:// or rediss:// URL into BullMQ connection options. */
export function redisConnection(redisUrl: string): ConnectionOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
    tls: url.protocol === 'rediss:' ? {} : undefined,
    // Required by BullMQ workers: commands wait for Redis to come back instead of failing.
    maxRetriesPerRequest: null,
  };
}

export type QueueOptions = {
  redisUrl: string;
  prefix: string;
  /** Tries per stage before it's marked failed. */
  attempts?: number;
};

export function createEvaluationQueue({ redisUrl, prefix, attempts = 2 }: QueueOptions) {
  return new Queue<EvaluationJob, void, StageName>(QUEUE_NAMES.evaluations, {
    connection: redisConnection(redisUrl),
    prefix,
    defaultJobOptions: {
      attempts,
      backoff: { type: 'exponential', delay: 1000 },
      removeOnComplete: { age: 24 * 3600, count: 5000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}
export type EvaluationQueue = ReturnType<typeof createEvaluationQueue>;

/**
 * One job per (evaluation, stage). The fixed ID means enqueueing the same stage twice
 * is a no-op while the first job still exists, so a re-delivered job can't fork the pipeline.
 */
export const stageJobId = (evaluationId: string, stage: StageName) => `${evaluationId}-${stage}`;

export function enqueueStage(queue: EvaluationQueue, job: EvaluationJob) {
  return queue.add(job.stage, job, { jobId: stageJobId(job.evaluationId, job.stage) });
}

/** Re-enqueues a stage even if an old (failed) job with the same ID is still stored. */
export async function requeueStage(queue: EvaluationQueue, job: EvaluationJob) {
  const existing = await queue.getJob(stageJobId(job.evaluationId, job.stage));
  if (existing) await existing.remove();
  return enqueueStage(queue, job);
}
