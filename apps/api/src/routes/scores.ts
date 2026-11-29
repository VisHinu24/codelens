/**
 * Scores (M9). The evaluator reads each category's raw metrics, formula and evidence, changes
 * the weights for an evaluation, and overrides a category with a mandatory note. Every change
 * re-scores from the stored raw scores (no re-run) and is written to the audit log.
 */
import type { PrismaClient } from '@codelens/db';
import type { Logger } from '@codelens/server';
import {
  BAND_LABEL,
  rescore,
  resolveRubric,
  weightsProblem,
  type Band,
  type ScoreSummary,
} from '@codelens/scoring';
import {
  DEFAULT_RUBRIC,
  EvaluationIdParamsSchema,
  OverrideScoreSchema,
  SCORE_CATEGORIES,
  ScoreCategoryParamsSchema,
  UpdateRubricSchema,
  type ScoreCategory,
} from '@codelens/shared';
import { Router } from 'express';
import { HttpError } from '../errors';
import { currentAuth, currentOrg, policy } from '../auth/policy';
import { evaluationScope } from '../auth/scope';
import { customRubric } from '../rubrics';

export type ScoreRouteDeps = { prisma: PrismaClient; logger: Logger; orgId: string };

export const CATEGORY_LABEL: Record<ScoreCategory, string> = {
  runnability: 'Runnability and setup',
  functionality: 'Functionality',
  architecture: 'Architecture and design',
  security: 'Security',
  engineering: 'Engineering practices',
  understanding: 'Understanding (viva)',
};

export function scoresRouter(deps: ScoreRouteDeps) {
  const { prisma } = deps;
  const router = Router();

  async function findEvaluation(id: string) {
    const evaluation = await prisma.evaluation.findFirst({
      where: evaluationScope(id),
      include: { submission: { select: { orgId: true } } },
    });
    if (!evaluation) throw new HttpError(404, 'not_found', 'Evaluation not found');
    return evaluation;
  }

  async function view(id: string) {
    const evaluation = await findEvaluation(id);
    const [scores, codeQuality, audit, rubric] = await Promise.all([
      prisma.score.findMany({ where: { evaluationId: id } }),
      prisma.finding.groupBy({
        by: ['severity'],
        where: { evaluationId: id, OR: [{ category: 'code_quality' }, { module: 'M7' }] },
        _count: { _all: true },
      }),
      prisma.auditLog.findMany({
        where: { evaluationId: id, action: { startsWith: 'score.' } },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      resolveRubric(prisma, id),
    ]);
    const summary = evaluation.scoreSummary as ScoreSummary | null;
    const byCat = new Map(scores.map((s) => [s.category, s]));
    return {
      evaluationId: id,
      scored: !!evaluation.scoredAt,
      scoredAt: evaluation.scoredAt?.toISOString() ?? null,
      total: evaluation.scoreTotal,
      band: evaluation.scoreBand,
      bandLabel: evaluation.scoreBand ? BAND_LABEL[evaluation.scoreBand as Band] : null,
      redFlags: summary?.redFlags ?? [],
      deterministicShare: summary?.deterministicShare ?? null,
      excluded: summary?.excluded ?? [],
      rubric: {
        ...rubric,
        custom: !!evaluation.rubricId,
        defaults: DEFAULT_RUBRIC.weights,
      },
      categories: SCORE_CATEGORIES.filter((c) => byCat.has(c)).map((category) => {
        const s = byCat.get(category)!;
        return {
          category,
          label: CATEGORY_LABEL[category],
          raw: s.raw,
          effectiveRaw: s.overrideRaw ?? s.raw,
          applicable: s.applicable,
          included: s.included,
          source: s.source,
          weight: s.weight,
          weighted: s.weighted,
          override:
            s.overrideRaw === null
              ? null
              : {
                  raw: s.overrideRaw,
                  note: s.overrideNote,
                  at: s.overriddenAt?.toISOString() ?? null,
                  by: s.overriddenById,
                },
          details: s.details,
        };
      }),
      // Shown in the report, never part of the score (PRD M7/M9).
      codeQuality: {
        scored: false,
        findings: Object.fromEntries(codeQuality.map((g) => [g.severity, g._count._all])),
      },
      audit: audit.map((a) => ({
        id: a.id,
        action: a.action,
        target: a.target,
        before: a.before,
        after: a.after,
        note: a.note,
        by: a.actorId,
        at: a.createdAt.toISOString(),
      })),
    };
  }

  async function requireScored(id: string) {
    const evaluation = await findEvaluation(id);
    if (!evaluation.scoredAt)
      throw new HttpError(409, 'not_scored', 'This evaluation has not been scored yet');
    return evaluation;
  }

  router.get('/:id/score', policy('report.read'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    res.json(await view(id));
  });

  /** Weights for this evaluation: reuses an identical custom rubric or adds a new version. */
  router.put('/:id/score/rubric', policy('score.manage'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const body = UpdateRubricSchema.parse(req.body ?? {});
    const problem = weightsProblem(body.weights);
    if (problem) throw new HttpError(400, 'invalid_weights', problem);
    await requireScored(id);
    const before = await resolveRubric(prisma, id);
    const thresholds = body.thresholds ?? before.thresholds;
    const { rubric, weights } = await customRubric(prisma, currentOrg(), body.weights, thresholds);
    if (before.id === rubric.id) {
      res.json(await view(id)); // already in use: nothing changes
      return;
    }
    await prisma.$transaction([
      prisma.evaluation.update({ where: { id }, data: { rubricId: rubric.id } }),
      prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          evaluationId: id,
          action: 'score.rubric_changed',
          target: 'rubric',
          before: { name: before.name, version: before.version, weights: before.weights },
          after: { name: rubric.name, version: rubric.version, weights },
        },
      }),
    ]);
    await rescore(prisma, id);
    res.json(await view(id));
  });

  /** Back to the inherited rubric (cohort, org default or CodeLens default). */
  router.delete('/:id/score/rubric', policy('score.manage'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const evaluation = await requireScored(id);
    if (evaluation.rubricId) {
      const before = await resolveRubric(prisma, id);
      await prisma.evaluation.update({ where: { id }, data: { rubricId: null } });
      const after = await resolveRubric(prisma, id);
      await prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          evaluationId: id,
          action: 'score.rubric_reset',
          target: 'rubric',
          before: { name: before.name, version: before.version, weights: before.weights },
          after: { name: after.name, version: after.version, weights: after.weights },
        },
      });
      await rescore(prisma, id);
    }
    res.json(await view(id));
  });

  router.put('/:id/score/categories/:category', policy('score.manage'), async (req, res) => {
    const { id, category } = ScoreCategoryParamsSchema.parse(req.params);
    EvaluationIdParamsSchema.parse({ id });
    const body = OverrideScoreSchema.parse(req.body ?? {});
    await requireScored(id);
    const row = await prisma.score.findUnique({
      where: { evaluationId_category: { evaluationId: id, category } },
    });
    if (!row) throw new HttpError(404, 'not_found', 'No score for this category');
    if (body.raw === null && row.overrideRaw === null)
      throw new HttpError(409, 'no_override', 'This category has no override to remove');
    await prisma.$transaction([
      prisma.score.update({
        where: { id: row.id },
        data:
          body.raw === null
            ? { overrideRaw: null, overrideNote: null, overriddenAt: null, overriddenById: null }
            : {
                overrideRaw: Math.round(body.raw * 10) / 10,
                overrideNote: body.note,
                overriddenAt: new Date(),
                overriddenById: currentAuth().userId,
              },
      }),
      prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          evaluationId: id,
          action: body.raw === null ? 'score.override_removed' : 'score.override',
          target: category,
          before: { raw: row.raw, override: row.overrideRaw, note: row.overrideNote },
          after: { raw: row.raw, override: body.raw },
          note: body.note,
        },
      }),
    ]);
    await rescore(prisma, id);
    deps.logger.info({ evaluationId: id, category, override: body.raw }, 'score override');
    res.json(await view(id));
  });

  return router;
}
