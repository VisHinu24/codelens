/**
 * Cohorts (M9): classes graded together. The table reads one row per submission, a rubric change
 * re-scores in the background without re-running anything, and grades export as CSV.
 */
import type { Cohort, PrismaClient, Rubric } from '@codelens/db';
import {
  cohortCsv,
  cohortStats,
  filterCohortRows,
  loadCohortRows,
  sortCohortRows,
  unmatchedForLms,
} from '@codelens/report';
import { weightsProblem } from '@codelens/scoring';
import {
  enqueueReportsJob,
  enqueueStage,
  type EvaluationQueue,
  type Logger,
  type ReportsQueue,
  type Storage,
} from '@codelens/server';
import {
  BulkSubmissionRowSchema,
  BulkSubmissionsSchema,
  CohortExportQuerySchema,
  CohortIdParamsSchema,
  CohortTableQuerySchema,
  CreateCohortSchema,
  DEFAULT_RUBRIC,
  RubricThresholdsSchema,
  RubricWeightsSchema,
  UpdateCohortSchema,
  UpdateRubricSchema,
  type CohortRescoreView,
  type CohortSummary,
} from '@codelens/shared';
import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../errors';
import { currentAuth, currentOrg, policy } from '../auth/policy';
import { cohortScope } from '../auth/scope';
import { audit } from '../audit';
import { deleteSubmissions } from '@codelens/report';
import { customRubric } from '../rubrics';

export type CohortRouteDeps = {
  prisma: PrismaClient;
  queue: EvaluationQueue;
  logger: Logger;
  orgId: string;
  reportsQueue?: ReportsQueue;
  storage: Storage;
};

const safeFileName = (name: string) =>
  name
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'cohort';

export function cohortsRouter(deps: CohortRouteDeps) {
  const { prisma } = deps;
  const router = Router();

  async function findCohort(id: string) {
    const cohort = await prisma.cohort.findFirst({
      where: { id, ...cohortScope() },
      include: { rubric: true },
    });
    if (!cohort) throw new HttpError(404, 'not_found', 'Cohort not found');
    return cohort;
  }

  async function summaryOf(
    cohort: Cohort & { rubric: Rubric | null },
    orgDefault: Rubric | null,
  ): Promise<CohortSummary> {
    const rows = await loadCohortRows(prisma, cohort.id);
    const row = cohort.rubric ?? orgDefault;
    const weights = RubricWeightsSchema.safeParse(row?.weights);
    return {
      id: cohort.id,
      name: cohort.name,
      deadline: cohort.deadline?.toISOString() ?? null,
      includesMinors: cohort.includesMinors,
      createdAt: cohort.createdAt.toISOString(),
      rubric: {
        name: row?.name ?? DEFAULT_RUBRIC.name,
        version: row?.version ?? DEFAULT_RUBRIC.version,
        custom: !!cohort.rubric,
        weights: weights.success ? weights.data : DEFAULT_RUBRIC.weights,
      },
      stats: cohortStats(rows),
    };
  }

  const orgDefaultRubric = () =>
    prisma.rubric.findFirst({
      where: { orgId: currentOrg(), isDefault: true },
      orderBy: { version: 'desc' },
    });

  const rescoreView = (
    r: { id: string; status: string; total: number; done: number; failed: number } | null,
  ): CohortRescoreView =>
    r
      ? {
          id: r.id,
          status: r.status as NonNullable<CohortRescoreView>['status'],
          total: r.total,
          done: r.done,
          failed: r.failed,
        }
      : null;

  /** Only one re-score per cohort at a time, or an older one could finish last. */
  async function startRescore(cohortId: string) {
    if (!deps.reportsQueue) {
      throw new HttpError(503, 'queue_unavailable', 'Background jobs are not available');
    }
    const rescore = await prisma.cohortRescore.create({ data: { cohortId } });
    try {
      await enqueueReportsJob(deps.reportsQueue, {
        kind: 'cohort_rescore',
        rescoreId: rescore.id,
        orgId: currentOrg(),
      });
    } catch (err) {
      deps.logger.error({ err, cohortId }, 'failed to queue cohort re-score');
      await prisma.cohortRescore.update({
        where: { id: rescore.id },
        data: { status: 'failed', finishedAt: new Date() },
      });
      throw new HttpError(503, 'queue_unavailable', 'Could not queue the re-score; try again');
    }
    return rescore;
  }

  async function refuseIfRescoring(cohortId: string) {
    const active = await prisma.cohortRescore.findFirst({
      where: { cohortId, status: { in: ['queued', 'running'] } },
    });
    if (active) throw new HttpError(409, 'rescore_running', 'A re-score is already running');
  }

  router.get('/', policy('cohort.read'), async (_req, res) => {
    const [cohorts, orgDefault] = await Promise.all([
      prisma.cohort.findMany({
        where: cohortScope(),
        include: { rubric: true },
        orderBy: { createdAt: 'desc' },
      }),
      orgDefaultRubric(),
    ]);
    res.json({ items: await Promise.all(cohorts.map((c) => summaryOf(c, orgDefault))) });
  });

  router.post('/', policy('cohort.manage'), async (req, res) => {
    const body = CreateCohortSchema.parse(req.body ?? {});
    const cohort = await prisma.cohort.create({
      data: {
        orgId: currentOrg(),
        name: body.name,
        deadline: body.deadline ? new Date(body.deadline) : null,
        includesMinors: body.includesMinors ?? false,
        // Whoever creates a cohort belongs to it, so an evaluator can see what they made.
        members: { create: { userId: currentAuth().userId } },
      },
      include: { rubric: true },
    });
    res.status(201).json(await summaryOf(cohort, await orgDefaultRubric()));
  });

  router.get('/:id', policy('cohort.read'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const cohort = await findCohort(id);
    const [orgDefault, rescore] = await Promise.all([
      orgDefaultRubric(),
      prisma.cohortRescore.findFirst({ where: { cohortId: id }, orderBy: { createdAt: 'desc' } }),
    ]);
    res.json({ ...(await summaryOf(cohort, orgDefault)), rescore: rescoreView(rescore) });
  });

  /** Deletes the cohort with every submission in it and their stored files. Admins only. */
  router.delete('/:id', policy('data.delete'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const cohort = await findCohort(id);
    const busy = await prisma.evaluation.count({
      where: { submission: { cohortId: id }, status: { in: ['queued', 'running'] } },
    });
    if (busy) throw new HttpError(409, 'busy', 'Wait for running evaluations to finish');
    const submissions = await prisma.submission.findMany({
      where: { cohortId: id },
      select: { id: true },
    });
    await audit(prisma, {
      action: 'cohort.deleted',
      target: id,
      before: { name: cohort.name, submissions: submissions.length },
    });
    const result = await deleteSubmissions(
      { prisma, storage: deps.storage },
      submissions.map((s) => s.id),
    );
    await prisma.cohort.delete({ where: { id } });
    res.json(result);
  });
  router.patch('/:id', policy('cohort.manage'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const body = UpdateCohortSchema.parse(req.body ?? {});
    await findCohort(id);
    const cohort = await prisma.cohort.update({
      where: { id },
      data: {
        ...(body.name !== undefined ? { name: body.name } : {}),
        ...(body.deadline !== undefined
          ? { deadline: body.deadline ? new Date(body.deadline) : null }
          : {}),
        ...(body.includesMinors !== undefined ? { includesMinors: body.includesMinors } : {}),
      },
      include: { rubric: true },
    });
    res.json(await summaryOf(cohort, await orgDefaultRubric()));
  });

  router.get('/:id/table', policy('cohort.read'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const { q, run, band, sort, dir, offset, limit } = CohortTableQuerySchema.parse(req.query);
    await findCohort(id);
    const all = await loadCohortRows(prisma, id);
    const rows = sortCohortRows(filterCohortRows(all, { q, run, band }), sort, dir);
    res.json({ rows: rows.slice(offset, offset + limit), total: rows.length, all: all.length });
  });

  router.post('/:id/submissions', policy('cohort.manage'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const { rows } = BulkSubmissionsSchema.parse(req.body ?? {});
    await findCohort(id);
    const key = (r: {
      submitterName: string;
      repoUrl: string | null;
      branch?: string | null;
      commitSha?: string | null;
    }) =>
      [r.submitterName.toLowerCase(), r.repoUrl, r.branch ?? '', r.commitSha ?? ''].join('\u0000');
    const existing = await prisma.submission.findMany({
      where: { cohortId: id },
      select: { submitterName: true, repoUrl: true, branch: true, commitSha: true },
    });
    const seen = new Set(existing.map(key));
    const results: Array<{
      index: number;
      status: 'created' | 'skipped' | 'invalid' | 'failed';
      evaluationId?: string;
      message?: string;
    }> = [];
    for (const [index, raw] of rows.entries()) {
      const parsed = BulkSubmissionRowSchema.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        results.push({
          index,
          status: 'invalid',
          message: issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid row',
        });
        continue;
      }
      const k = key(parsed.data);
      if (seen.has(k)) {
        results.push({ index, status: 'skipped', message: 'Already in this cohort' });
        continue;
      }
      seen.add(k);
      const created = await prisma.submission.create({
        data: {
          ...parsed.data,
          source: 'url',
          orgId: currentOrg(),
          cohortId: id,
          createdById: currentAuth().userId,
          evaluations: { create: { status: 'queued', stage: 'ingest' } },
        },
        include: { evaluations: true },
      });
      const evaluationId = created.evaluations[0]!.id;
      try {
        await enqueueStage(deps.queue, { evaluationId, orgId: currentOrg(), stage: 'ingest' });
        results.push({ index, status: 'created', evaluationId });
      } catch (err) {
        deps.logger.error({ err, evaluationId }, 'failed to queue submission');
        await prisma.evaluation.update({
          where: { id: evaluationId },
          data: { status: 'failed', finishedAt: new Date() },
        });
        results.push({ index, status: 'failed', evaluationId, message: 'Could not be queued' });
      }
    }
    const count = (s: string) => results.filter((r) => r.status === s).length;
    await audit(prisma, {
      action: 'cohort.submissions_imported',
      target: id,
      after: { created: count('created'), skipped: count('skipped'), invalid: count('invalid') },
    });
    res.status(207).json({
      created: count('created'),
      skipped: count('skipped'),
      invalid: count('invalid'),
      failed: count('failed'),
      results,
    });
  });

  // ---- Members: evaluators see the cohorts they belong to.

  const MemberSchema = z.strictObject({ email: z.email().max(320) });

  router.get('/:id/members', policy('cohort.read'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    await findCohort(id);
    const members = await prisma.cohortMember.findMany({
      where: { cohortId: id },
      include: { user: { select: { id: true, email: true, name: true, role: true } } },
      orderBy: { createdAt: 'asc' },
    });
    res.json({ items: members.map((m) => m.user) });
  });

  router.post('/:id/members', policy('cohort.manage'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const { email } = MemberSchema.parse(req.body ?? {});
    await findCohort(id);
    const sameEmail = { equals: email, mode: 'insensitive' as const };
    // Emails are unique across CodeLens, so this finds the account in whichever org holds it.
    const user = await prisma.user.findFirst({ where: { email: sameEmail } });
    if (user && user.orgId !== currentOrg()) {
      throw new HttpError(
        409,
        'other_org',
        'That email has an account in another organisation. An account belongs to one organisation, so it cannot join this cohort',
      );
    }
    if (!user || user.removedAt) {
      // The usual cause: invited, but the account only exists after their first sign-in.
      const invite = await prisma.invite.findFirst({
        where: {
          orgId: currentOrg(),
          email: sameEmail,
          acceptedAt: null,
          revokedAt: null,
          expiresAt: { gt: new Date() },
        },
      });
      throw invite
        ? new HttpError(
            409,
            'invite_pending',
            "They're invited but haven't signed in yet. Add them after their first sign-in",
          )
        : new HttpError(
            404,
            'not_found',
            user
              ? 'That person was removed from this org'
              : 'Nobody with that email in this org. An admin can invite them in Settings',
          );
    }
    if (user.role === 'student') {
      throw new HttpError(
        409,
        'not_staff',
        "That's a student account. Only admins and evaluators can be cohort members",
      );
    }
    await prisma.$transaction([
      prisma.cohortMember.upsert({
        where: { cohortId_userId: { cohortId: id, userId: user.id } },
        update: {},
        create: { cohortId: id, userId: user.id },
      }),
      prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          action: 'cohort.member_added',
          target: id,
          after: { userId: user.id, email: user.email },
        },
      }),
    ]);
    res.status(201).json({ id: user.id, email: user.email, name: user.name, role: user.role });
  });

  router.delete('/:id/members/:userId', policy('cohort.manage'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse({ id: req.params.id });
    const userId = z.string().min(1).max(64).parse(req.params.userId);
    await findCohort(id);
    const { count } = await prisma.cohortMember.deleteMany({ where: { cohortId: id, userId } });
    if (!count) throw new HttpError(404, 'not_found', 'Not a member of this cohort');
    await prisma.auditLog.create({
      data: {
        orgId: currentOrg(),
        actorId: currentAuth().userId,
        action: 'cohort.member_removed',
        target: id,
        after: { userId },
      },
    });
    res.status(204).end();
  });
  router.put('/:id/rubric', policy('cohort.manage'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const body = UpdateRubricSchema.parse(req.body ?? {});
    const problem = weightsProblem(body.weights);
    if (problem) throw new HttpError(400, 'invalid_weights', problem);
    const cohort = await findCohort(id);
    await refuseIfRescoring(id);
    const inherited = cohort.rubric ?? (await orgDefaultRubric());
    const parsed = RubricThresholdsSchema.safeParse(inherited?.thresholds);
    const thresholds =
      body.thresholds ?? (parsed.success ? parsed.data : DEFAULT_RUBRIC.thresholds);
    const { rubric, weights } = await customRubric(prisma, currentOrg(), body.weights, thresholds);
    await prisma.$transaction([
      prisma.cohort.update({ where: { id }, data: { rubricId: rubric.id } }),
      prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          action: 'cohort.rubric_changed',
          target: id,
          before: cohort.rubric
            ? { name: cohort.rubric.name, version: cohort.rubric.version }
            : { name: 'inherited' },
          after: { name: rubric.name, version: rubric.version, weights },
        },
      }),
    ]);
    res.status(202).json({ rescore: rescoreView(await startRescore(id)) });
  });

  router.delete('/:id/rubric', policy('cohort.manage'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const cohort = await findCohort(id);
    if (!cohort.rubricId) {
      res.json({ rescore: null });
      return;
    }
    await refuseIfRescoring(id);
    await prisma.$transaction([
      prisma.cohort.update({ where: { id }, data: { rubricId: null } }),
      prisma.auditLog.create({
        data: {
          orgId: currentOrg(),
          actorId: currentAuth().userId,
          action: 'cohort.rubric_changed',
          target: id,
          before: { name: cohort.rubric?.name, version: cohort.rubric?.version },
          after: { name: 'inherited' },
        },
      }),
    ]);
    res.status(202).json({ rescore: rescoreView(await startRescore(id)) });
  });

  router.get('/:id/rescore', policy('cohort.read'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    await findCohort(id);
    const rescore = await prisma.cohortRescore.findFirst({
      where: { cohortId: id },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ rescore: rescoreView(rescore) });
  });

  router.get('/:id/export.csv', policy('report.export'), async (req, res) => {
    const { id } = CohortIdParamsSchema.parse(req.params);
    const { format, q, run, band, sort, dir } = CohortExportQuerySchema.parse(req.query);
    const cohort = await findCohort(id);
    const rows = sortCohortRows(
      filterCohortRows(await loadCohortRows(prisma, id), { q, run, band }),
      sort,
      dir,
    );
    await audit(prisma, {
      action: 'export.csv',
      target: id,
      after: { format, rows: rows.length, cohort: cohort.name },
    });
    res
      .status(200)
      .set({
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="${safeFileName(cohort.name)}-${format}.csv"`,
        'x-codelens-left-out': String(unmatchedForLms(rows, format).length),
        'cache-control': 'no-store',
      })
      .send(cohortCsv(rows, format));
  });

  return router;
}
