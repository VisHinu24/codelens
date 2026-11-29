/**
 * `/me/*`, students only: their own reports, in the student view. "Their own" means submissions
 * in their org whose `studentRef` is the email they signed in with.
 */
import type { PrismaClient } from '@codelens/db';
import { buildReport } from '@codelens/report';
import type { Storage } from '@codelens/server';
import { EvaluationIdParamsSchema } from '@codelens/shared';
import { Router } from 'express';
import { currentAuth, currentOrg, policy } from '../auth/policy';
import { recordView } from '../audit';
import { privacyNotice } from '../privacy';
import { HttpError } from '../errors';

export function meRouter(deps: { prisma: PrismaClient; storage: Storage }) {
  const { prisma } = deps;
  const router = Router();

  const ownSubmissions = () => ({
    orgId: currentOrg(),
    studentRef: { equals: currentAuth().email, mode: 'insensitive' as const },
  });

  router.get('/reports', policy('student.read'), async (_req, res) => {
    const rows = await prisma.submission.findMany({
      where: ownSubmissions(),
      include: {
        cohort: { select: { name: true } },
        // The latest finished evaluation is the one a student sees.
        evaluations: {
          where: { status: 'completed' },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            finishedAt: true,
            scoreTotal: true,
            scoreBand: true,
            runResult: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    res.json({
      items: rows
        .filter((s) => s.evaluations.length)
        .map((s) => {
          const e = s.evaluations[0]!;
          return {
            evaluationId: e.id,
            repoUrl: s.repoUrl,
            cohort: s.cohort?.name ?? null,
            finishedAt: e.finishedAt?.toISOString() ?? null,
            total: e.scoreTotal,
            band: e.scoreBand,
            runResult: e.runResult,
          };
        }),
    });
  });

  router.get('/reports/:id', policy('student.read'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const own = await prisma.evaluation.findFirst({
      where: { id, status: 'completed', submission: ownSubmissions() },
      select: { id: true },
    });
    if (!own) throw new HttpError(404, 'not_found', 'Report not found');
    const report = await buildReport({ ...deps, orgId: currentOrg() }, id, 'student');
    if (!report) throw new HttpError(404, 'not_found', 'Report not found');
    await recordView(prisma, id, 'student');
    res.json({ ...report, privacy: await privacyNotice(prisma, id) });
  });

  return router;
}
