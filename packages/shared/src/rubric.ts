import { z } from 'zod';
import { ScoreCategorySchema } from './finding';

export const RubricWeightsSchema = z
  .record(ScoreCategorySchema, z.number().nonnegative())
  .refine((w) => Object.values(w).some((v) => v > 0), 'At least one weight must be positive');

export const RubricThresholdsSchema = z.object({
  excellent: z.number(),
  good: z.number(),
  average: z.number(),
});

/** PRD "Scoring rubric" defaults: out of 100. */
export const DEFAULT_RUBRIC = {
  name: 'CodeLens default',
  version: 1,
  weights: {
    runnability: 25,
    functionality: 30,
    architecture: 15,
    security: 10,
    engineering: 10,
    understanding: 10,
  },
  thresholds: { excellent: 85, good: 70, average: 50 },
} as const satisfies {
  name: string;
  version: number;
  weights: z.infer<typeof RubricWeightsSchema>;
  thresholds: z.infer<typeof RubricThresholdsSchema>;
};

/** PUT /evaluations/:id/score/rubric: weights for this evaluation (thresholds optional). */
export const UpdateRubricSchema = z.strictObject({
  weights: z.strictObject(
    Object.fromEntries(
      ScoreCategorySchema.options.map((c) => [c, z.number().min(0).max(100)]),
    ) as Record<z.infer<typeof ScoreCategorySchema>, z.ZodNumber>,
  ),
  thresholds: RubricThresholdsSchema.refine(
    (t) => t.excellent > t.good && t.good > t.average && t.average >= 0 && t.excellent <= 100,
    'Thresholds must satisfy 100 >= excellent > good > average >= 0',
  ).optional(),
});

export const ScoreCategoryParamsSchema = z.strictObject({
  id: z.string().min(1),
  category: ScoreCategorySchema,
});

/** PUT /evaluations/:id/score/categories/:category: set (raw 0-100) or remove (null); note required. */
export const OverrideScoreSchema = z.strictObject({
  raw: z.number().min(0).max(100).nullable(),
  note: z.string().trim().min(5, 'Say why (at least 5 characters)').max(2000),
});
