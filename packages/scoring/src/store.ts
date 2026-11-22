/**
 * Scores in Postgres. The scoring stage saves each category's computed raw score with its
 * details; everything after that (new weights, an override, a graded viva) only re-runs
 * `rescore`, which recombines the stored raw scores. Nothing here reads object storage or runs
 * the pipeline again.
 */
import type { Prisma, PrismaClient } from '@codelens/db';
import {
  RubricThresholdsSchema,
  RubricWeightsSchema,
  SCORE_CATEGORIES,
  type ScoreCategory,
} from '@codelens/shared';
import { understanding, type VivaInput } from './categories';
import {
  combine,
  DEFAULT_RUBRIC_INPUT,
  redFlags,
  type RedFlag,
  type RubricInput,
  type ScoreTotal,
} from './rubric';
import type { CategoryResult, ScoringFinding } from './types';

type Db = PrismaClient | Prisma.TransactionClient;

export type ScoreSummary = Omit<ScoreTotal, 'categories'> & { redFlags: RedFlag[] };

/** Rubric row → scoring input; a malformed row falls back to the default rubric. */
export function rubricFromRow(row: {
  id: string;
  name: string;
  version: number;
  weights: unknown;
  thresholds: unknown;
}): RubricInput {
  const weights = RubricWeightsSchema.safeParse(row.weights);
  const thresholds = RubricThresholdsSchema.safeParse(row.thresholds);
  if (!weights.success) return DEFAULT_RUBRIC_INPUT;
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    weights: weights.data,
    thresholds: thresholds.success ? thresholds.data : DEFAULT_RUBRIC_INPUT.thresholds,
  };
}

/** The evaluation's own rubric, else its cohort's, else the org default, else CodeLens's. */
export async function resolveRubric(db: Db, evaluationId: string): Promise<RubricInput> {
  const e = await db.evaluation.findUniqueOrThrow({
    where: { id: evaluationId },
    select: {
      rubric: true,
      submission: { select: { orgId: true, cohort: { select: { rubric: true } } } },
    },
  });
  const row =
    e.rubric ??
    e.submission.cohort?.rubric ??
    (await db.rubric.findFirst({
      where: { orgId: e.submission.orgId, isDefault: true },
      orderBy: { version: 'desc' },
    }));
  return row ? rubricFromRow(row) : DEFAULT_RUBRIC_INPUT;
}

/** The latest viva session that isn't cancelled, with its questions' grades. */
export async function vivaInputOf(db: Db, evaluationId: string): Promise<VivaInput> {
  const session = await db.vivaSession.findFirst({
    where: { evaluationId, status: { not: 'cancelled' } },
    orderBy: { createdAt: 'desc' },
  });
  if (!session) return null;
  const questions = await db.vivaQuestion.findMany({
    where: { evaluationId },
    select: { grade: true, overrideGrade: true },
  });
  // Grades only mean something once the student has submitted.
  const done = ['submitted', 'graded', 'grading_failed'].includes(session.status);
  return {
    sessionId: session.id,
    status: session.status,
    questions: questions.map((q) => ({
      grade: done ? q.grade : null,
      overridden: q.overrideGrade !== null,
    })),
  };
}

const json = (v: unknown) => v as Prisma.InputJsonValue;

/** Saves computed category results (keeps any override), then rescores. */
export async function saveCategoryResults(
  db: PrismaClient,
  evaluationId: string,
  results: readonly CategoryResult[],
): Promise<ScoreSummary | null> {
  await db.$transaction(
    results.map((r) =>
      db.score.upsert({
        where: { evaluationId_category: { evaluationId, category: r.category } },
        create: {
          evaluationId,
          category: r.category,
          raw: r.raw,
          applicable: r.applicable,
          source: r.source,
          details: json(r),
          weight: 0,
          weighted: 0,
          rubricVersion: 0,
        },
        update: {
          raw: r.raw,
          applicable: r.applicable,
          source: r.source,
          details: json(r),
          computedAt: new Date(),
        },
      }),
    ),
  );
  return rescore(db, evaluationId);
}

/**
 * Recombines the stored raw scores with the current rubric, overrides and viva grades, and
 * saves weights, the total, the band and red flags. Returns null before the scoring stage has
 * run (nothing to combine yet).
 */
export async function rescore(
  db: PrismaClient,
  evaluationId: string,
): Promise<ScoreSummary | null> {
  const computed = await db.score.count({
    where: { evaluationId, category: { not: 'understanding' } },
  });
  if (!computed) return null;

  // Understanding follows the viva: recomputed from the grades every time.
  const viva = understanding(await vivaInputOf(db, evaluationId));
  await db.score.upsert({
    where: { evaluationId_category: { evaluationId, category: 'understanding' } },
    create: {
      evaluationId,
      category: 'understanding',
      raw: viva.raw,
      applicable: viva.applicable,
      source: viva.source,
      details: json(viva),
      weight: 0,
      weighted: 0,
      rubricVersion: 0,
    },
    update: {
      raw: viva.raw,
      applicable: viva.applicable,
      source: viva.source,
      details: json(viva),
      computedAt: new Date(),
    },
  });

  const [rows, rubric, findings] = await Promise.all([
    db.score.findMany({ where: { evaluationId } }),
    resolveRubric(db, evaluationId),
    db.finding.findMany({
      where: { evaluationId, category: 'security' },
      select: {
        id: true,
        module: true,
        category: true,
        severity: true,
        title: true,
        ruleId: true,
        source: true,
      },
    }),
  ]);
  const reasons: Partial<Record<ScoreCategory, string>> = {};
  for (const r of rows) {
    const reason = (r.details as { reason?: string | null } | null)?.reason;
    if (reason) reasons[r.category] = reason;
  }
  const total = combine(
    rows.map((r) => ({
      category: r.category,
      applicable: r.applicable,
      raw: r.raw,
      source: r.source as CategoryResult['source'],
      override: r.overrideRaw !== null ? { raw: r.overrideRaw, note: r.overrideNote ?? '' } : null,
    })),
    rubric,
    reasons,
  );
  const { categories, ...rest } = total;
  const summary: ScoreSummary = {
    ...rest,
    redFlags: redFlags(findings as unknown as ScoringFinding[]),
  };
  const byCat = new Map(categories.map((c) => [c.category, c]));
  await db.$transaction([
    ...SCORE_CATEGORIES.filter((c) => rows.some((r) => r.category === c)).map((category) => {
      const c = byCat.get(category)!;
      return db.score.update({
        where: { evaluationId_category: { evaluationId, category } },
        data: {
          included: c.included,
          weight: c.weight,
          weighted: c.weighted,
          rubricVersion: rubric.version,
        },
      });
    }),
    db.evaluation.update({
      where: { id: evaluationId },
      data: {
        scoreTotal: total.total,
        scoreBand: total.band,
        scoreSummary: json(summary),
        scoredAt: new Date(),
      },
    }),
  ]);
  return summary;
}
