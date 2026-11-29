/**
 * The evaluator's report (M9), its evidence with secrets masked, PDF export and read-only links.
 * A link's token is random and only its hash is stored; the view it opens is built for its
 * audience on the server.
 */
import type { PrismaClient } from '@codelens/db';
import { buildReport, reportHash, resolveEvidence, resolveTrace } from '@codelens/report';
import { enqueueReportsJob, type Logger, type ReportsQueue, type Storage } from '@codelens/server';
import {
  CreateShareSchema,
  EvaluationIdParamsSchema,
  ShareParamsSchema,
  ShareTokenParamsSchema,
  type ShareView,
} from '@codelens/shared';
import { Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../errors';
import { currentAuth, currentOrg, policy } from '../auth/policy';
import { evaluationScope } from '../auth/scope';
import { audit, recordView, VIEW_WINDOW_MS } from '../audit';
import { privacyNotice } from '../privacy';

export type ReportRouteDeps = {
  prisma: PrismaClient;
  storage: Storage;
  logger: Logger;
  orgId: string;
  reportsQueue?: ReportsQueue;
};

const EvidenceParamsSchema = z.strictObject({
  id: EvaluationIdParamsSchema.shape.id,
  evidenceId: z.string().regex(/^ev_(file|log|api_trace|tool)_[0-9a-f]{14}$/, 'Invalid evidence'),
});
const TraceParamsSchema = z.strictObject({
  id: EvaluationIdParamsSchema.shape.id,
  index: z.coerce.number().int().min(0).max(100_000),
});

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const shareView = (s: {
  id: string;
  audience: ShareView['audience'];
  createdAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  lastViewedAt: Date | null;
  viewCount: number;
}): ShareView => ({
  id: s.id,
  audience: s.audience,
  createdAt: s.createdAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
  revokedAt: s.revokedAt?.toISOString() ?? null,
  lastViewedAt: s.lastViewedAt?.toISOString() ?? null,
  viewCount: s.viewCount,
});

const safeFileName = (name: string) =>
  name
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'report';

export function reportsRouter(deps: ReportRouteDeps) {
  const { prisma } = deps;
  const router = Router();

  async function requireEvaluation(id: string) {
    const row = await prisma.evaluation.findFirst({
      where: evaluationScope(id),
      select: { submission: { select: { orgId: true, submitterName: true } } },
    });
    if (!row) throw new HttpError(404, 'not_found', 'Evaluation not found');
    return row.submission;
  }

  async function evaluatorReport(id: string) {
    await requireEvaluation(id);
    const report = await buildReport({ ...deps, orgId: currentOrg() }, id, 'evaluator');
    if (!report) throw new HttpError(404, 'not_found', 'Evaluation not found');
    return report;
  }

  router.get('/:id/report', policy('report.read'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const report = await evaluatorReport(id);
    await recordView(prisma, id, 'evaluator');
    res.json(report);
  });

  router.get('/:id/evidence/:evidenceId', policy('report.read'), async (req, res) => {
    const { id, evidenceId } = EvidenceParamsSchema.parse(req.params);
    await requireEvaluation(id);
    const item = await resolveEvidence({ ...deps, orgId: currentOrg() }, id, evidenceId);
    if (!item) throw new HttpError(404, 'evidence_unavailable', 'This evidence is unavailable');
    await recordView(prisma, id, 'evaluator');
    res.json(item);
  });

  router.get('/:id/traces/:index', policy('report.read'), async (req, res) => {
    const { id, index } = TraceParamsSchema.parse(req.params);
    await requireEvaluation(id);
    const item = await resolveTrace({ ...deps, orgId: currentOrg() }, id, index);
    if (!item) throw new HttpError(404, 'evidence_unavailable', 'This request is unavailable');
    res.json(item);
  });

  // ---- PDF

  router.post('/:id/report/pdf', policy('report.export'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const report = await evaluatorReport(id);
    if (!deps.reportsQueue) {
      throw new HttpError(503, 'queue_unavailable', 'Background jobs are not available');
    }
    const contentHash = reportHash(report);
    const existing = await prisma.reportExport.findUnique({
      where: { evaluationId_contentHash: { evaluationId: id, contentHash } },
    });
    if (existing && existing.status !== 'failed') {
      res.status(existing.status === 'completed' ? 200 : 202).json({
        id: existing.id,
        status: existing.status,
        error: null,
      });
      return;
    }
    const row = await prisma.reportExport.upsert({
      where: { evaluationId_contentHash: { evaluationId: id, contentHash } },
      create: { evaluationId: id, contentHash },
      update: { status: 'queued', error: null },
    });
    try {
      await enqueueReportsJob(deps.reportsQueue, {
        kind: 'pdf',
        exportId: row.id,
        orgId: currentOrg(),
      });
    } catch (err) {
      deps.logger.error({ err, evaluationId: id }, 'failed to queue PDF');
      await prisma.reportExport.update({
        where: { id: row.id },
        data: { status: 'failed', error: 'Could not queue the PDF' },
      });
      throw new HttpError(503, 'queue_unavailable', 'Could not queue the PDF; try again');
    }
    res.status(202).json({ id: row.id, status: 'queued', error: null });
  });

  router.get('/:id/report/pdf', policy('report.export'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const contentHash = reportHash(await evaluatorReport(id));
    const row = await prisma.reportExport.findUnique({
      where: { evaluationId_contentHash: { evaluationId: id, contentHash } },
    });
    res.json(
      row
        ? { id: row.id, status: row.status, error: row.error }
        : { id: null, status: 'none', error: null },
    );
  });

  router.get('/:id/report/pdf/download', policy('report.export'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const report = await evaluatorReport(id);
    const row = await prisma.reportExport.findUnique({
      where: { evaluationId_contentHash: { evaluationId: id, contentHash: reportHash(report) } },
    });
    if (row?.status !== 'completed' || !row.storageKey) {
      throw new HttpError(409, 'pdf_not_ready', 'Generate the PDF first');
    }
    await audit(prisma, {
      action: 'export.pdf',
      evaluationId: id,
      subject: { evaluationId: id, submitterName: report.header.submitterName },
    });
    res
      .status(200)
      .set({
        'content-type': 'application/pdf',
        'content-disposition': `attachment; filename="${safeFileName(report.header.submitterName)}-report.pdf"`,
        'cache-control': 'no-store',
      })
      .send(await deps.storage.getBytes(row.storageKey));
  });

  // ---- Read-only links

  router.get('/:id/shares', policy('share.manage'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    await requireEvaluation(id);
    const rows = await prisma.reportShare.findMany({
      where: { evaluationId: id },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ items: rows.map(shareView) });
  });

  router.post('/:id/shares', policy('share.manage'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const body = CreateShareSchema.parse(req.body ?? {});
    await requireEvaluation(id);
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + body.expiresInDays * 86_400_000);
    const [share] = await prisma.$transaction([
      prisma.reportShare.create({
        data: { evaluationId: id, tokenHash: hashToken(token), audience: body.audience, expiresAt },
      }),
      prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          evaluationId: id,
          action: 'share.created',
          target: body.audience,
          after: { expiresAt: expiresAt.toISOString() },
        },
      }),
    ]);
    // The only time the token is available.
    res.status(201).json({ ...shareView(share), token, path: `/shared/${token}` });
  });

  router.delete('/:id/shares/:shareId', policy('share.manage'), async (req, res) => {
    const { id, shareId } = ShareParamsSchema.parse(req.params);
    await requireEvaluation(id);
    const share = await prisma.reportShare.findFirst({
      where: { id: shareId, evaluationId: id },
    });
    if (!share) throw new HttpError(404, 'not_found', 'Link not found');
    if (!share.revokedAt) {
      await prisma.$transaction([
        prisma.reportShare.update({ where: { id: shareId }, data: { revokedAt: new Date() } }),
        prisma.auditLog.create({
          data: {
            orgId: currentOrg(),
            actorId: currentAuth().userId,
            evaluationId: id,
            action: 'share.revoked',
            target: share.audience,
          },
        }),
      ]);
    }
    res.status(204).end();
  });

  return router;
}

/** What someone holding a link can reach: exactly one audience-limited report. */
export function sharedRouter(deps: ReportRouteDeps) {
  const { prisma } = deps;
  const router = Router();

  router.use((_req, res, next) => {
    res.set({
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
      'cache-control': 'no-store',
    });
    next();
  });

  router.get('/:token', async (req, res) => {
    const { token } = ShareTokenParamsSchema.parse(req.params);
    const share = await prisma.reportShare.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { evaluation: { select: { submission: { select: { orgId: true } } } } },
    });
    // Unknown, expired and revoked links look the same. The token alone decides: it is global.
    if (!share || share.revokedAt || share.expiresAt <= new Date()) {
      throw new HttpError(404, 'not_found', 'This link is not valid');
    }
    // The report is read in the org the shared evaluation belongs to.
    const report = await buildReport(
      { ...deps, orgId: share.evaluation.submission.orgId },
      share.evaluationId,
      share.audience,
    );
    if (!report) throw new HttpError(404, 'not_found', 'This link is not valid');
    // A link view has no signed-in actor; one entry per link per 30 minutes is enough.
    const quiet = share.lastViewedAt && Date.now() - share.lastViewedAt.getTime() < VIEW_WINDOW_MS;
    await prisma.$transaction([
      prisma.reportShare.update({
        where: { id: share.id },
        data: { viewCount: { increment: 1 }, lastViewedAt: new Date() },
      }),
      ...(quiet
        ? []
        : [
            prisma.auditLog.create({
              data: {
                orgId: share.evaluation.submission.orgId,
                evaluationId: share.evaluationId,
                action: 'share.viewed',
                target: share.id,
                after: { audience: share.audience },
                subject: {
                  evaluationId: share.evaluationId,
                  submitterName: report.header.submitterName,
                },
              },
            }),
          ]),
    ]);
    // Students reading their feedback see the privacy notice; reviewers don't need it.
    res.json(
      share.audience === 'student'
        ? { ...report, privacy: await privacyNotice(prisma, share.evaluationId) }
        : report,
    );
  });

  return router;
}
