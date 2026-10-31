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
