import { z } from 'zod';

/** Pipeline stages in run order: five sandbox stages, then AI and scoring. */
export const STAGES = [
  'ingest',
  'static_analysis',
  'setup',
  'runtime',
  'api_test',
  'understanding',
  'quality_review',
  'viva',
  'scoring',
] as const;
export const StageNameSchema = z.enum(STAGES);
export type StageName = z.infer<typeof StageNameSchema>;

/** Every report section shows one of these; partial reports are first-class. */
export const StageStatusSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('completed'), finishedAt: z.iso.datetime() }),
  z.object({ status: z.literal('skipped'), reason: z.string().min(1) }),
  z.object({
    status: z.literal('failed'),
    error: z.string().min(1),
    finishedAt: z.iso.datetime(),
  }),
]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

export const StageStatusMapSchema = z.partialRecord(StageNameSchema, StageStatusSchema);
export type StageStatusMap = z.infer<typeof StageStatusMapSchema>;
