import { z } from 'zod';
import type { PipelineModule } from './common';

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

/** Start of the reason every later stage is skipped with when ingest finds an unsupported stack. */
export const UNSUPPORTED_STACK_REASON = 'Project is not supported in V1: ';

/** Findings modules each stage writes (stages not built yet write none). */
export const STAGE_MODULES: Readonly<Partial<Record<StageName, readonly PipelineModule[]>>> = {
  ingest: ['M1'],
  static_analysis: ['M2'],
  setup: ['M3'],
  runtime: ['M3a', 'M4'],
  api_test: ['M5'],
  quality_review: ['M7'],
};

/** Stages a re-run with new env values reuses; everything from runtime on runs again. */
export const REUSED_ON_ENV_RERUN = ['ingest', 'static_analysis', 'setup'] as const;

/** The findings modules those reused stages wrote (copied over to the re-run). */
export const modulesOfStages = (stages: readonly StageName[]): PipelineModule[] =>
  stages.flatMap((s) => STAGE_MODULES[s] ?? []);

const timing = {
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
};

/**
 * Per-stage state. `running` is transient; every report section ends as
 * completed, skipped (with reason) or failed. Partial reports are first-class.
 */
export const StageStatusSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('running'),
    startedAt: z.iso.datetime(),
    attempt: z.number().int().positive(),
  }),
  z.object({
    status: z.literal('completed'),
    ...timing,
    /** Object-storage keys this stage wrote, by name. */
    artefacts: z.record(z.string(), z.string()).default({}),
  }),
  z.object({
    status: z.literal('skipped'),
    reason: z.string().min(1),
    ...z.object(timing).partial().shape,
  }),
  z.object({
    status: z.literal('failed'),
    error: z.string().min(1),
    attempt: z.number().int().positive(),
    ...timing,
  }),
]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

export const StageStatusMapSchema = z.partialRecord(StageNameSchema, StageStatusSchema);
export type StageStatusMap = z.infer<typeof StageStatusMapSchema>;

/** The stage after `stage`, or null when it's the last one. */
export function nextStage(stage: StageName): StageName | null {
  return STAGES[STAGES.indexOf(stage) + 1] ?? null;
}

/** Completed and skipped stages never re-run; that's what makes resume safe. */
export function isStageDone(status: StageStatus | undefined): boolean {
  return status?.status === 'completed' || status?.status === 'skipped';
}

/** First stage that hasn't finished, i.e. where a resumed run should start. */
export function firstUnfinishedStage(statuses: StageStatusMap): StageName | null {
  return STAGES.find((s) => !isStageDone(statuses[s])) ?? null;
}
