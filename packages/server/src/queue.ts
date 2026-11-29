import {
  QUEUE_NAMES,
  REPORTS_QUEUE,
  VIVA_GRADING_QUEUE,
  type EvaluationJob,
  type ReportsJob,
  type StageName,
  type VivaGradingJob,
} from '@codelens/shared';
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

/** Live viva grading: one job per submitted session, run by the worker. */
export function createVivaGradingQueue({ redisUrl, prefix, attempts = 3 }: QueueOptions) {
  return new Queue<VivaGradingJob, void, 'grade'>(VIVA_GRADING_QUEUE, {
    connection: redisConnection(redisUrl),
    prefix,
    defaultJobOptions: {
      attempts,
      // Rate limits on the free AI tier clear within a minute or two.
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { age: 24 * 3600, count: 5000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}
export type VivaGradingQueue = ReturnType<typeof createVivaGradingQueue>;

/** PDFs, cohort re-scores and webhook deliveries. */
export function createReportsQueue({ redisUrl, prefix, attempts = 3 }: QueueOptions) {
  return new Queue<ReportsJob, void, ReportsJob['kind']>(REPORTS_QUEUE, {
    connection: redisConnection(redisUrl),
    prefix,
    defaultJobOptions: {
      attempts,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 3600, count: 2000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    },
  });
}
export type ReportsQueue = ReturnType<typeof createReportsQueue>;

export const enqueueReportsJob = (queue: ReportsQueue, job: ReportsJob) =>
  queue.add(job.kind, job, job.kind === 'webhook' ? { attempts: 5 } : {});

/** Queues grading for a session; a finished or failed earlier job for it is replaced. */
export async function enqueueVivaGrading(queue: VivaGradingQueue, job: VivaGradingJob) {
  const existing = await queue.getJob(job.sessionId);
  if (existing && !(await existing.isActive())) await existing.remove();
  return queue.add('grade', job, { jobId: job.sessionId });
}
