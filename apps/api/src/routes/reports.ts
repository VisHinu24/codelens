/** The evaluator's report (M9) and the evidence behind each finding, with secrets masked. */
import type { PrismaClient } from '@codelens/db';
import { buildReport, resolveEvidence, resolveTrace } from '@codelens/report';
import type { Storage } from '@codelens/server';
import { EvaluationIdParamsSchema } from '@codelens/shared';
import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../errors';

export type ReportRouteDeps = { prisma: PrismaClient; storage: Storage; orgId: string };

const EvidenceParamsSchema = z.strictObject({
  id: EvaluationIdParamsSchema.shape.id,
  evidenceId: z.string().regex(/^ev_(file|log|api_trace|tool)_[0-9a-f]{14}$/, 'Invalid evidence'),
});
const TraceParamsSchema = z.strictObject({
  id: EvaluationIdParamsSchema.shape.id,
  index: z.coerce.number().int().min(0).max(100_000),
});

export function reportsRouter(deps: ReportRouteDeps) {
  const router = Router();

  async function requireEvaluation(id: string) {
    const row = await deps.prisma.evaluation.findUnique({
      where: { id },
      select: { submission: { select: { orgId: true } } },
    });
    if (!row || row.submission.orgId !== deps.orgId)
      throw new HttpError(404, 'not_found', 'Evaluation not found');
  }

  router.get('/:id/report', async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const report = await buildReport(deps, id, 'evaluator');
    if (!report) throw new HttpError(404, 'not_found', 'Evaluation not found');
    res.json(report);
  });

  router.get('/:id/evidence/:evidenceId', async (req, res) => {
    const { id, evidenceId } = EvidenceParamsSchema.parse(req.params);
    await requireEvaluation(id);
    const item = await resolveEvidence(deps, id, evidenceId);
    if (!item) throw new HttpError(404, 'evidence_unavailable', 'This evidence is unavailable');
    res.json(item);
  });

  router.get('/:id/traces/:index', async (req, res) => {
    const { id, index } = TraceParamsSchema.parse(req.params);
    await requireEvaluation(id);
    const item = await resolveTrace(deps, id, index);
    if (!item) throw new HttpError(404, 'evidence_unavailable', 'This request is unavailable');
    res.json(item);
  });

  return router;
}
