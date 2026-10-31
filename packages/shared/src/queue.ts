import { z } from 'zod';
import { StageNameSchema } from './stage';

export const QUEUE_NAMES = { evaluations: 'evaluations' } as const;

/** Payload the API puts on the queue and the worker reads. */
export const EvaluationJobSchema = z.object({
  evaluationId: z.string().min(1),
  orgId: z.string().min(1),
  /** Start (or resume) from this stage. */
  stage: StageNameSchema.default('ingest'),
});
export type EvaluationJob = z.infer<typeof EvaluationJobSchema>;
