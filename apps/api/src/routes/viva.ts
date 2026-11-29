/**
 * Viva (M8). Evaluators read the questions with expected answers, open a timed session for the
 * student, and override grades. Students open the session with a secret link: the timer starts
 * when they press start, answers save as they type, and the server enforces the deadline (with
 * 30 s grace); a session left open past it is submitted on the next request. Submitting queues
 * AI grading in the worker. The student never sees expected answers or grades.
 */
import type { Prisma, PrismaClient, VivaQuestion, VivaSession } from '@codelens/db';
import { rescore } from '@codelens/scoring';
import { enqueueVivaGrading, type Logger, type VivaGradingQueue } from '@codelens/server';
import {
  CreateVivaSessionSchema,
  EvaluationIdParamsSchema,
  OverrideVivaGradeSchema,
  SaveVivaAnswersSchema,
  VIVA_GRACE_MS,
  VIVA_LINK_TTL_MS,
  VivaQuestionParamsSchema,
  VivaTokenParamsSchema,
} from '@codelens/shared';
import { Router } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { HttpError } from '../errors';
import { currentAuth, currentOrg, policy } from '../auth/policy';
import { evaluationScope } from '../auth/scope';
import { privacyNotice } from '../privacy';

export type VivaRouteDeps = {
  prisma: PrismaClient;
  logger: Logger;
  orgId: string;
  /** Without it, submitted sessions wait for a re-grade request. */
  vivaQueue?: VivaGradingQueue;
};

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

const SessionParamsSchema = z.strictObject({
  id: EvaluationIdParamsSchema.shape.id,
  sessionId: EvaluationIdParamsSchema.shape.id,
});

/** Viva score for the evaluator: graded questions count, ungraded ones don't yet. */
function scoreOf(questions: VivaQuestion[]) {
  const graded = questions.filter((q) => q.grade !== null);
  return {
    questions: questions.length,
    answered: questions.filter((q) => (q.studentAnswer ?? '').trim()).length,
    graded: graded.length,
    overridden: questions.filter((q) => q.overrideGrade !== null).length,
    /** Mean grade over all questions, 0–100, once every question has a grade. */
    percent:
      questions.length && graded.length === questions.length
        ? Math.round((graded.reduce((s, q) => s + q.grade!, 0) / questions.length) * 1000) / 10
        : null,
  };
}

const sessionView = (s: VivaSession) => ({
  id: s.id,
  status: s.status,
  timeLimitSec: s.timeLimitSec,
  createdAt: s.createdAt.toISOString(),
  expiresAt: s.expiresAt.toISOString(),
  startedAt: s.startedAt?.toISOString() ?? null,
  deadlineAt: s.deadlineAt?.toISOString() ?? null,
  submittedAt: s.submittedAt?.toISOString() ?? null,
  gradedAt: s.gradedAt?.toISOString() ?? null,
  gradingError: s.gradingError,
});

export function vivaRouters(deps: VivaRouteDeps) {
  const { prisma } = deps;

  async function findEvaluation(id: string) {
    const evaluation = await prisma.evaluation.findFirst({
      where: evaluationScope(id),
      include: { submission: true },
    });
    if (!evaluation) throw new HttpError(404, 'not_found', 'Evaluation not found');
    return evaluation;
  }

  async function queueGrading(sessionId: string) {
    if (!deps.vivaQueue) {
      deps.logger.warn({ sessionId }, 'no viva grading queue; grading not queued');
      return false;
    }
    try {
      // Students submit without signing in, so the org comes from the session's evaluation.
      const { evaluation } = await prisma.vivaSession.findUniqueOrThrow({
        where: { id: sessionId },
        select: { evaluation: { select: { submission: { select: { orgId: true } } } } },
      });
      await enqueueVivaGrading(deps.vivaQueue, {
        sessionId,
        orgId: evaluation.submission.orgId,
      });
      return true;
    } catch (err) {
      deps.logger.error({ err, sessionId }, 'failed to queue viva grading');
      return false;
    }
  }

  /** open → submitted, once (a concurrent second submit changes nothing). */
  async function submit(session: VivaSession, now: Date) {
    const { count } = await prisma.vivaSession.updateMany({
      where: { id: session.id, status: 'open' },
      data: { status: 'submitted', submittedAt: now },
    });
    if (count) await queueGrading(session.id);
    return prisma.vivaSession.findUniqueOrThrow({ where: { id: session.id } });
  }

  const pastDeadline = (s: VivaSession, now: Date) =>
    !!s.deadlineAt && now.getTime() > s.deadlineAt.getTime() + VIVA_GRACE_MS;

  /** The session behind a student link, submitted first if its time ran out. */
  async function studentSession(token: string) {
    const now = new Date();
    let session = await prisma.vivaSession.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!session || session.status === 'cancelled')
      throw new HttpError(404, 'not_found', 'This viva link is not valid');
    if (session.status === 'created' && now > session.expiresAt)
      throw new HttpError(410, 'link_expired', 'This viva link has expired');
    if (session.status === 'open' && pastDeadline(session, now))
      session = await submit(session, now);
    return { session, now };
  }

  // ---- Evaluator: /evaluations/:id/viva...
  const evaluator = Router();

  evaluator.get('/:id/viva', policy('viva.manage'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    await findEvaluation(id);
    const [questions, sessions] = await Promise.all([
      prisma.vivaQuestion.findMany({ where: { evaluationId: id }, orderBy: { position: 'asc' } }),
      prisma.vivaSession.findMany({ where: { evaluationId: id }, orderBy: { createdAt: 'desc' } }),
    ]);
    res.json({
      evaluationId: id,
      score: scoreOf(questions),
      session: sessions.find((s) => s.status !== 'cancelled')
        ? sessionView(sessions.find((s) => s.status !== 'cancelled')!)
        : null,
      sessions: sessions.map(sessionView),
      questions: questions.map((q) => ({
        id: q.id,
        position: q.position,
        kind: q.kind,
        difficulty: q.difficulty,
        question: q.question,
        context: q.context,
        expectedAnswer: q.expectedAnswer,
        codeRef: q.codeRef,
        code: q.code,
        source: 'ai',
        studentAnswer: q.studentAnswer,
        answeredAt: q.answeredAt?.toISOString() ?? null,
        grade: q.grade,
        ai:
          q.aiGrade === null
            ? null
            : { grade: q.aiGrade, verdict: q.aiVerdict, feedback: q.aiFeedback },
        override:
          q.overrideGrade === null
            ? null
            : {
                grade: q.overrideGrade,
                note: q.overrideNote,
                at: q.overriddenAt?.toISOString() ?? null,
                by: q.overriddenById,
              },
      })),
    });
  });

  evaluator.post('/:id/viva/sessions', policy('viva.manage'), async (req, res) => {
    const { id } = EvaluationIdParamsSchema.parse(req.params);
    const body = CreateVivaSessionSchema.parse(req.body ?? {});
    await findEvaluation(id);
    const questions = await prisma.vivaQuestion.count({ where: { evaluationId: id } });
    if (!questions)
      throw new HttpError(409, 'no_questions', 'This evaluation has no viva questions');
    const active = await prisma.vivaSession.findFirst({
      where: { evaluationId: id, status: { not: 'cancelled' } },
    });
    if (active && !body.replace)
      throw new HttpError(
        409,
        'session_exists',
        'A viva session already exists; send "replace": true to cancel it and clear its answers',
      );

    const token = randomBytes(32).toString('base64url');
    const ops: Prisma.PrismaPromise<unknown>[] = [];
    if (active)
      ops.push(
        prisma.vivaSession.updateMany({
          where: { evaluationId: id, status: { not: 'cancelled' } },
          data: { status: 'cancelled' },
        }),
        prisma.vivaQuestion.updateMany({
          where: { evaluationId: id },
          data: {
            studentAnswer: null,
            answeredAt: null,
            grade: null,
            aiGrade: null,
            aiVerdict: null,
            aiFeedback: null,
            gradedAt: null,
            overrideGrade: null,
            overrideNote: null,
            overriddenAt: null,
            overriddenById: null,
          },
        }),
      );
    const create = prisma.vivaSession.create({
      data: {
        evaluationId: id,
        tokenHash: hashToken(token),
        timeLimitSec: body.timeLimitMinutes * 60,
        expiresAt: new Date(Date.now() + VIVA_LINK_TTL_MS),
      },
    });
    const results = await prisma.$transaction([...ops, create]);
    const session = results.at(-1) as VivaSession;
    // A replaced session drops the old grades, so the viva leaves the score until regraded.
    if (active) await rescore(prisma, id);
    // The token is shown once; only its hash is stored.
    res.status(201).json({ ...sessionView(session), token, studentPath: `/viva/${token}` });
  });

  evaluator.patch('/:id/viva/questions/:questionId', policy('viva.manage'), async (req, res) => {
    const { id, questionId } = VivaQuestionParamsSchema.parse(req.params);
    const body = OverrideVivaGradeSchema.parse(req.body ?? {});
    const evaluation = await findEvaluation(id);
    const q = await prisma.vivaQuestion.findFirst({ where: { id: questionId, evaluationId: id } });
    if (!q) throw new HttpError(404, 'not_found', 'Question not found');
    // An override changes the Understanding score, so it is audited like a score override.
    const audit = prisma.auditLog.create({
      data: {
        orgId: currentOrg(),
        actorId: currentAuth().userId,
        evaluationId: id,
        action: body.grade === null ? 'viva.grade_override_removed' : 'viva.grade_override',
        target: `question ${q.position}`,
        before: { grade: q.grade, overrideGrade: q.overrideGrade, aiGrade: q.aiGrade },
        after: { grade: body.grade === null ? q.aiGrade : body.grade },
        note: body.grade === null ? null : (body.note ?? null),
        subject: { evaluationId: id, submitterName: evaluation.submission.submitterName },
      },
    });
    const update = prisma.vivaQuestion.update({
      where: { id: q.id },
      data:
        body.grade === null
          ? {
              overrideGrade: null,
              overrideNote: null,
              overriddenAt: null,
              overriddenById: null,
              grade: q.aiGrade,
            }
          : {
              overrideGrade: body.grade,
              overrideNote: body.note ?? null,
              overriddenAt: new Date(),
              overriddenById: currentAuth().userId,
              grade: body.grade,
            },
    });
    const [updated] = await prisma.$transaction([update, audit]);
    await rescore(prisma, id);
    res.json({
      id: updated.id,
      grade: updated.grade,
      aiGrade: updated.aiGrade,
      overrideGrade: updated.overrideGrade,
      overrideNote: updated.overrideNote,
    });
  });

  evaluator.post('/:id/viva/sessions/:sessionId/grade', policy('viva.manage'), async (req, res) => {
    const { id, sessionId } = SessionParamsSchema.parse(req.params);
    await findEvaluation(id);
    const s = await prisma.vivaSession.findFirst({ where: { id: sessionId, evaluationId: id } });
    if (!s) throw new HttpError(404, 'not_found', 'Session not found');
    if (!['submitted', 'graded', 'grading_failed'].includes(s.status))
      throw new HttpError(409, 'not_submitted', `The session is ${s.status}, not submitted`);
    await prisma.vivaSession.update({
      where: { id: s.id },
      data: { status: 'submitted', gradingError: null },
    });
    if (!(await queueGrading(s.id)))
      throw new HttpError(503, 'queue_unavailable', 'Could not queue grading; try again');
    res.status(202).json({ id: s.id, status: 'submitted' });
  });

  // ---- Student: /viva/:token...
  const student = Router();

  student.get('/:token', async (req, res) => {
    const { token } = VivaTokenParamsSchema.parse(req.params);
    const { session, now } = await studentSession(token);
    const base = {
      status:
        session.status === 'created' || session.status === 'open' ? session.status : 'submitted',
      timeLimitSec: session.timeLimitSec,
      serverNow: now.toISOString(),
      startedAt: session.startedAt?.toISOString() ?? null,
      deadlineAt: session.deadlineAt?.toISOString() ?? null,
      submittedAt: session.submittedAt?.toISOString() ?? null,
      privacy: await privacyNotice(prisma, session.evaluationId),
    };
    const questions = await prisma.vivaQuestion.findMany({
      where: { evaluationId: session.evaluationId },
      orderBy: { position: 'asc' },
    });
    if (session.status !== 'open') {
      res.json({ ...base, questionCount: questions.length });
      return;
    }
    res.json({
      ...base,
      questionCount: questions.length,
      questions: questions.map((q) => ({
        id: q.id,
        position: q.position,
        kind: q.kind,
        difficulty: q.difficulty,
        question: q.question,
        context: q.context,
        file: (q.codeRef as { file?: string }).file ?? null,
        answer: q.studentAnswer ?? '',
      })),
    });
  });

  student.post('/:token/start', async (req, res) => {
    const { token } = VivaTokenParamsSchema.parse(req.params);
    const { session, now } = await studentSession(token);
    if (session.status === 'created') {
      await prisma.vivaSession.updateMany({
        where: { id: session.id, status: 'created' },
        data: {
          status: 'open',
          startedAt: now,
          deadlineAt: new Date(now.getTime() + session.timeLimitSec * 1000),
        },
      });
    } else if (session.status !== 'open') {
      throw new HttpError(409, 'already_submitted', 'This viva has already been submitted');
    }
    const s = await prisma.vivaSession.findUniqueOrThrow({ where: { id: session.id } });
    res.json({
      status: s.status,
      startedAt: s.startedAt,
      deadlineAt: s.deadlineAt,
      serverNow: now,
    });
  });

  async function saveAnswers(session: VivaSession, answers: Record<string, string>, now: Date) {
    const ids = Object.keys(answers);
    if (!ids.length) return 0;
    const known = await prisma.vivaQuestion.findMany({
      where: { evaluationId: session.evaluationId, id: { in: ids } },
      select: { id: true },
    });
    if (known.length !== ids.length)
      throw new HttpError(400, 'unknown_question', 'An answer is for a question not in this viva');
    await prisma.$transaction(
      ids.map((qid) =>
        prisma.vivaQuestion.update({
          where: { id: qid },
          data: { studentAnswer: answers[qid]!, answeredAt: now },
        }),
      ),
    );
    return ids.length;
  }

  student.put('/:token/answers', async (req, res) => {
    const { token } = VivaTokenParamsSchema.parse(req.params);
    const { answers } = SaveVivaAnswersSchema.parse(req.body ?? {});
    const { session, now } = await studentSession(token);
    if (session.status === 'created')
      throw new HttpError(409, 'not_started', 'Start the viva before answering');
    if (session.status !== 'open')
      throw new HttpError(409, 'already_submitted', 'Time is up: this viva has been submitted');
    const saved = await saveAnswers(session, answers, now);
    res.json({ saved, deadlineAt: session.deadlineAt, serverNow: now });
  });

  student.post('/:token/submit', async (req, res) => {
    const { token } = VivaTokenParamsSchema.parse(req.params);
    const body = SaveVivaAnswersSchema.partial().parse(req.body ?? {});
    const found = await studentSession(token);
    const { now } = found;
    let { session } = found;
    if (session.status === 'created')
      throw new HttpError(409, 'not_started', 'Start the viva before submitting');
    if (session.status === 'open') {
      if (body.answers) await saveAnswers(session, body.answers, now);
      session = await submit(session, now);
    }
    res.json({ status: 'submitted', submittedAt: session.submittedAt });
  });

  return { evaluator, student };
}
