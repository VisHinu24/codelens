/**
 * M8 viva. The `viva` stage writes 10–15 questions specific to the code (AI, validated, cached
 * per commit) to Postgres and `ai/viva.json`. Grading of a live viva runs here too, on its own
 * queue, after the student submits: each answer is scored against the expected answer and the
 * code, and the evaluator can override any grade (the API keeps an override over a re-grade).
 */
import { rescore } from '@codelens/scoring';
import {
  createAiRun,
  providerFromConfig,
  storageCache,
  type AiConfig,
  type LlmProvider,
} from '@codelens/ai';
import type { PrismaClient } from '@codelens/db';
import { redisConnection, type Logger, type Storage } from '@codelens/server';
import {
  aiCachePrefix,
  artefactKeys,
  ProjectManifestSchema,
  VIVA_GRADING_QUEUE,
  VivaGradingJobSchema,
  type VivaGradingJob,
} from '@codelens/shared';
import type { Understanding } from '@codelens/understanding';
import { generateViva, gradeAnswers, majorVersions } from '@codelens/viva';
import { UnrecoverableError, Worker } from 'bullmq';
import { aiBlockedReason } from './ai-allowed';
import { aiSession, readOptional, readSources, readStaticOutputs, usageOf } from './ai-session';
import type { StageHandler } from './pipeline';
import { loadProject } from './source';

export function createVivaStage(opts: {
  workRoot: string;
  ai: AiConfig;
  /** Questions per evaluation, 10–15 (default 12). */
  questions?: number;
}): StageHandler {
  return async (ctx) => {
    if (opts.ai.provider === 'none') return { status: 'skipped', reason: opts.ai.reason };
    if (ctx.aiBlocked) return { status: 'skipped', reason: ctx.aiBlocked };
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const { tree } = await loadProject(ctx, opts.workRoot, manifest);
    const { lineCounts, texts, contentHash } = await readSources(tree);
    const { functions } = await readStaticOutputs(ctx);
    const packageJsons: string[] = [];
    for (const f of tree.files)
      if (/(^|\/)package\.json$/.test(f) && !f.includes('node_modules/')) {
        const text = await tree.read(f);
        if (text) packageJsons.push(text);
      }

    const session = aiSession(ctx, opts.ai, manifest, contentHash);
    const r = await generateViva(
      {
        manifest,
        functions,
        lineCounts,
        fileText: (f) => texts.get(f),
        versions: majorVersions(packageJsons),
        // M6's feature map, when the understanding stage ran: the feature names in context lines.
        features:
          (
            await readOptional<Pick<Understanding, 'features'>>(
              ctx,
              ctx.keys.aiFile('understanding.json'),
            )
          )?.features ?? [],
      },
      { ai: session, ...(opts.questions ? { count: opts.questions } : {}) },
    );
    const usage = usageOf(session);
    const artefacts: Record<string, string> = {
      viva: await ctx.storage.putJson(ctx.keys.aiFile('viva.json'), r),
    };
    if (usage)
      artefacts.usage = await ctx.storage.putJson(ctx.keys.aiFile('viva-usage.json'), usage);
    ctx.log.info(
      {
        status: r.status,
        targets: r.targets.length,
        questions: r.status === 'completed' ? r.questions.length : 0,
        ...(usage
          ? { aiCalls: usage.calls, aiCached: usage.cachedCalls, aiCostUsd: usage.costUsd }
          : {}),
      },
      'viva questions finished',
    );
    // A provider outage leaves the report without a viva section; it doesn't fail the evaluation.
    if (r.status === 'skipped') return { status: 'skipped', reason: r.reason };
    if (r.status === 'failed')
      return { status: 'skipped', reason: `Viva questions could not be generated: ${r.reason}` };
    if (!r.questions.length)
      return { status: 'skipped', reason: 'No generated question passed the checks' };

    await ctx.saveVivaQuestions(
      r.questions.map((q) => ({
        position: q.position,
        kind: q.kind,
        difficulty: q.difficulty,
        question: q.question,
        expectedAnswer: q.expectedAnswer,
        codeRef: q.codeRef,
        context: q.context,
        code: q.code,
      })),
    );
    return { status: 'completed', artefacts };
  };
}

export type VivaGradingDeps = {
  prisma: PrismaClient;
  storage: Storage;
  logger: Logger;
  ai: AiConfig;
  /** Replaces the configured provider (tests). */
  provider?: LlmProvider;
};

/**
 * Grades a submitted session. Grades already given are cached, so a retry only redoes the
 * answers that failed. On the last attempt, what could be graded is kept and the session is
 * marked `grading_failed` with the reason.
 */
export async function processVivaGradingJob(
  deps: VivaGradingDeps,
  data: unknown,
  { finalAttempt }: { finalAttempt: boolean },
) {
  const parsed = VivaGradingJobSchema.safeParse(data);
  if (!parsed.success) throw new UnrecoverableError(`Invalid job: ${parsed.error.message}`);
  const job: VivaGradingJob = parsed.data;
  const log = deps.logger.child({ vivaSessionId: job.sessionId });

  const session = await deps.prisma.vivaSession.findUnique({
    where: { id: job.sessionId },
    include: { evaluation: { include: { submission: true } } },
  });
  if (!session || session.evaluation.submission.orgId !== job.orgId) {
    log.warn('viva session no longer exists; dropping job');
    return;
  }
  if (!['submitted', 'graded', 'grading_failed'].includes(session.status)) {
    log.info({ status: session.status }, 'viva session not submitted; dropping job');
    return;
  }
  const fail = async (reason: string) => {
    await deps.prisma.vivaSession.update({
      where: { id: session.id },
      data: { status: 'grading_failed', gradingError: reason.slice(0, 1000) },
    });
    log.warn({ reason }, 'viva grading failed');
  };
  if (deps.ai.provider === 'none') return fail(deps.ai.reason);
  const blocked = await aiBlockedReason(deps.prisma, session.evaluation.submission);
  if (blocked) return fail(blocked);

  const { evaluation } = session;
  const questions = await deps.prisma.vivaQuestion.findMany({
    where: { evaluationId: evaluation.id },
    orderBy: { position: 'asc' },
  });
  const keys = artefactKeys(evaluation.submission.orgId, evaluation.id);
  let commit = evaluation.submission.commitSha;
  if (!commit && evaluation.manifestKey && (await deps.storage.exists(evaluation.manifestKey))) {
    const m = ProjectManifestSchema.safeParse(await deps.storage.getJson(evaluation.manifestKey));
    commit = m.success ? (m.data.source.commitSha ?? null) : null;
  }
  const run = createAiRun({
    provider: deps.provider ?? providerFromConfig(deps.ai),
    models: deps.ai.models,
    commit: commit ?? `evaluation-${evaluation.id}`,
    cache: storageCache(deps.storage, aiCachePrefix(evaluation.submission.orgId)),
    runInputBudget: deps.ai.runInputBudget,
    maxInputPerCall: deps.ai.maxInputPerCall,
  });
  const r = await gradeAnswers(
    questions.map((q) => ({
      id: q.id,
      context: q.context,
      question: q.question,
      expectedAnswer: q.expectedAnswer,
      code: q.code,
      answer: q.studentAnswer ?? '',
    })),
    { run, maxInputPerCall: deps.ai.maxInputPerCall },
  );

  const gradedAt = new Date();
  const byId = new Map(questions.map((q) => [q.id, q]));
  await deps.prisma.$transaction(
    r.grades.map((g) =>
      deps.prisma.vivaQuestion.update({
        where: { id: g.id },
        data: {
          aiGrade: g.grade,
          aiVerdict: g.verdict,
          aiFeedback: g.feedback,
          gradedAt,
          // An evaluator's override always wins over the AI grade.
          grade: byId.get(g.id)?.overrideGrade ?? g.grade,
        },
      }),
    ),
  );
  await deps.storage.putJson(keys.aiFile(`viva-grading-${session.id}.json`), {
    ...r,
    usage: run.usage(),
  });
  log.info(
    {
      graded: r.grades.length,
      ungraded: r.ungraded.length,
      aiCalls: r.calls,
      aiCached: r.cachedCalls,
    },
    'viva graded',
  );

  if (r.ungraded.length) {
    const reason = `${r.ungraded.length} answer(s) not graded: ${r.ungraded[0]!.reason}`;
    // Let BullMQ try again later (rate limits clear); give up on the last attempt.
    if (!finalAttempt) throw new Error(reason);
    return fail(reason);
  }
  await deps.prisma.vivaSession.update({
    where: { id: session.id },
    data: { status: 'graded', gradedAt, gradingError: null },
  });
  // The viva now counts in the score (Understanding), with the weights rescaled back.
  const summary = await rescore(deps.prisma, session.evaluationId);
  if (summary) log.info({ total: summary.total, band: summary.band }, 'rescored with the viva');
}

export function createVivaGradingWorker(opts: {
  deps: VivaGradingDeps;
  redisUrl: string;
  prefix: string;
}) {
  return new Worker<VivaGradingJob, void, 'grade'>(
    VIVA_GRADING_QUEUE,
    (job) =>
      processVivaGradingJob(opts.deps, job.data, {
        finalAttempt: job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
      }),
    {
      connection: redisConnection(opts.redisUrl),
      prefix: opts.prefix,
      // One at a time: the free AI tier allows a few calls a minute.
      concurrency: 1,
    },
  );
}
