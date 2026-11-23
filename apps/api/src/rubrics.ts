/** Custom rubric rows, shared by the score page and new evaluations. */
import type { PrismaClient } from '@codelens/db';
import { SCORE_CATEGORIES } from '@codelens/shared';
import type { z } from 'zod';
import type { RubricThresholdsSchema, UpdateRubricSchema } from '@codelens/shared';

const CUSTOM_RUBRIC = 'Custom';

// Postgres reorders JSON keys, so compare value by value.
const same = (a: unknown, b: Record<string, number>) =>
  !!a &&
  typeof a === 'object' &&
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(b).every(([k, v]) => (a as Record<string, unknown>)[k] === v);

/** Reuses an identical `Custom` rubric, or adds the next version. */
export async function customRubric(
  prisma: PrismaClient,
  orgId: string,
  input: z.output<typeof UpdateRubricSchema>['weights'],
  thresholds: z.output<typeof RubricThresholdsSchema>,
) {
  const weights: Record<string, number> = Object.fromEntries(
    SCORE_CATEGORIES.map((c) => [c, input[c]]),
  );
  const customs = await prisma.rubric.findMany({
    where: { orgId, name: CUSTOM_RUBRIC },
    orderBy: { version: 'desc' },
  });
  const rubric =
    customs.find((r) => same(r.weights, weights) && same(r.thresholds, thresholds)) ??
    (await prisma.rubric.create({
      data: {
        orgId,
        name: CUSTOM_RUBRIC,
        version: (customs[0]?.version ?? 0) + 1,
        weights,
        thresholds,
      },
    }));
  return { rubric, weights };
}
