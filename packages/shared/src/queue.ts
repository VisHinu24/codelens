import { z } from 'zod';
import { StageNameSchema } from './stage';

/** Evaluation ids are cuids (lowercase letters and digits). They end up in paths and keys. */
export const EVALUATION_ID = /^[a-z0-9]{20,32}$/;
/** Org ids end up in object-storage keys: letters, digits, `_` and `-` only. */
export const ORG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export const QUEUE_NAMES = { evaluations: 'evaluations' } as const;

/** Payload the API puts on the queue and the worker reads. */
export const EvaluationJobSchema = z.object({
  evaluationId: z.string().regex(EVALUATION_ID, 'Invalid evaluation id'),
  orgId: z.string().regex(ORG_ID, 'Invalid org id'),
  /** Start (or resume) from this stage. */
  stage: StageNameSchema.default('ingest'),
});
export type EvaluationJob = z.infer<typeof EvaluationJobSchema>;
