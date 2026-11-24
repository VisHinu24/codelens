/**
 * Live viva end to end against real Postgres, Redis and S3: the viva stage saves questions, the
 * evaluator opens a session, the student answers through the secret link, grading runs (fake
 * AI provider), the evaluator overrides a grade, and the deadline is enforced by the server.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createFakeProvider } from '@codelens/ai';
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  createVivaGradingQueue,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { createPipelineWorker, type StageHandlers } from '@codelens/worker/pipeline';
import { stubHandlers } from '@codelens/worker/stages';
import { processVivaGradingJob } from '@codelens/worker/viva';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const vivaQueue = createVivaGradingQueue({ redisUrl: env.REDIS_URL, prefix });

const QUESTIONS = [
  ['what', 'easy', 'What does `protect` check?', 'The Bearer token, verified with JWT_SECRET.'],
  ['why', 'medium', 'Why is the password hashed in `pre(save)`?', 'So every save path hashes it.'],
  ['what_if', 'hard', 'What if `orderItems` is empty in `addOrderItems`?', 'It returns 400.'],
] as const;

const handlers: StageHandlers = {
  ...stubHandlers,
  viva: async (ctx) => {
    await ctx.saveVivaQuestions(
      QUESTIONS.map(([kind, difficulty, question, expectedAnswer], i) => ({
        position: i + 1,
        kind,
        difficulty,
        question,
        expectedAnswer,
        codeRef: { file: 'server/x.js', line: i + 1, endLine: i + 2 },
        context: `Orders · API route POST /api/orders, handled by \`h${i}\` in server/x.js`,
        code: `   ${i + 1} | code();`,
      })),
    );
    return { status: 'completed' };
  },
};
const worker = createPipelineWorker({
  deps: { prisma, storage, queue, logger, handlers },
  redisUrl: env.REDIS_URL,
  prefix,
  concurrency: 4,
});
const app = createApp({ prisma, queue, vivaQueue, storage, logger, orgId: env.DEFAULT_ORG_ID });

const submissionIds: string[] = [];
afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await vivaQueue.obliterate({ force: true });
  await vivaQueue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  storage.destroy();
  await prisma.$disconnect();
});

async function evaluated() {
  const res = await request(app)
    .post('/evaluations')
    .send({ repoUrl: 'https://github.com/acme/shop', submitterName: 'Viva Student' });
  submissionIds.push(res.body.submissionId);
  const id = res.body.id as string;
  for (let i = 0; i < 200; i++) {
    const r = await request(app).get(`/evaluations/${id}`);
    if (r.body.status === 'completed') return id;
    await new Promise((x) => setTimeout(x, 150));
  }
  throw new Error('evaluation did not complete');
}

// Grades by keyword, so each answer gets a known score.
const grader = createFakeProvider((req) => {
  const ids = [...req.prompt.matchAll(/### (\S+)\n[\s\S]*?<answer>\n([\s\S]*?)\n<\/answer>/g)];
  return JSON.stringify({
    grades: ids.map(([, id, answer]) => ({
      id,
      score: /JWT_SECRET/.test(answer!) ? 9 : 2,
      feedback: 'fake grade',
    })),
  });
});
const aiConfig = {
  provider: 'groq' as const,
  models: { small: 's', large: 'l' },
  runInputBudget: 400_000,
  maxInputPerCall: 4500,
};

describe('live viva', () => {
  it('runs a timed viva: answers, submit, AI grades, evaluator override', async () => {
    const id = await evaluated();
    const ev = await request(app).get(`/evaluations/${id}/viva`);
    expect(ev.status).toBe(200);
    expect(ev.body.questions.map((q: { kind: string }) => q.kind)).toEqual([
      'what',
      'why',
      'what_if',
    ]);
    expect(ev.body.questions[0].expectedAnswer).toContain('JWT_SECRET');
    expect(ev.body.session).toBeNull();

    const created = await request(app)
      .post(`/evaluations/${id}/viva/sessions`)
      .send({ timeLimitMinutes: 20 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ status: 'created', timeLimitSec: 1200 });
    const token = created.body.token as string;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    // Only the hash is stored.
    expect(await prisma.vivaSession.count({ where: { tokenHash: token } })).toBe(0);
    expect((await request(app).post(`/evaluations/${id}/viva/sessions`).send({})).status).toBe(409);

    // Before start: no questions shown.
    const before = await request(app).get(`/viva/${token}`);
    expect(before.body).toMatchObject({ status: 'created', questionCount: 3 });
    expect(before.body.questions).toBeUndefined();
    expect((await request(app).put(`/viva/${token}/answers`).send({ answers: {} })).status).toBe(
      409,
    );

    const start = await request(app).post(`/viva/${token}/start`);
    expect(start.body.status).toBe('open');
    const open = await request(app).get(`/viva/${token}`);
    const qs = open.body.questions as Array<Record<string, unknown>>;
    expect(qs).toHaveLength(3);
    // The student never sees expected answers or code.
    expect(JSON.stringify(open.body)).not.toContain('JWT_SECRET');
    expect(qs[0]).toMatchObject({
      position: 1,
      kind: 'what',
      file: 'server/x.js',
      context: 'Orders · API route POST /api/orders, handled by `h0` in server/x.js',
      answer: '',
    });

    const [q1, q2, q3] = qs.map((q) => q.id as string);
    const saved = await request(app)
      .put(`/viva/${token}/answers`)
      .send({
        answers: { [q1!]: 'It verifies the Bearer token with JWT_SECRET.', [q2!]: 'draft' },
      });
    expect(saved.body.saved).toBe(2);
    const bad = await request(app)
      .put(`/viva/${token}/answers`)
      .send({ answers: { ckxxxxxxxxxxxxxxxxxxxxxxx: 'x' } });
    expect(bad.status).toBe(400);

    const sub = await request(app)
      .post(`/viva/${token}/submit`)
      .send({ answers: { [q2!]: 'Hooks run on every save.' } });
    expect(sub.body.status).toBe('submitted');
    expect((await request(app).put(`/viva/${token}/answers`).send({ answers: {} })).status).toBe(
      409,
    );
    const session = await prisma.vivaSession.findFirstOrThrow({ where: { evaluationId: id } });
    expect(await vivaQueue.getJob(session.id)).toBeDefined();

    // The worker grades (fake provider): q1 mentions JWT_SECRET → 9, q2 → 2, q3 blank → 0.
    await processVivaGradingJob(
      { prisma, storage, logger, ai: aiConfig, provider: grader },
      { sessionId: session.id, orgId: env.DEFAULT_ORG_ID },
      { finalAttempt: true },
    );
    const graded = await request(app).get(`/evaluations/${id}/viva`);
    expect(graded.body.session.status).toBe('graded');
    expect(
      graded.body.questions.map((q: { grade: number; ai: { verdict: string } }) => [
        q.grade,
        q.ai.verdict,
      ]),
    ).toEqual([
      [0.9, 'correct'],
      [0.2, 'incorrect'],
      [0, 'no_answer'],
    ]);
    expect(graded.body.score).toMatchObject({
      questions: 3,
      answered: 2,
      graded: 3,
      percent: 36.7,
    });

    // Override q2; a re-grade keeps it; removing it brings the AI grade back.
    const ov = await request(app)
      .patch(`/evaluations/${id}/viva/questions/${q2}`)
      .send({ grade: 0.7, note: 'Explained it well in person' });
    expect(ov.body).toMatchObject({ grade: 0.7, aiGrade: 0.2, overrideGrade: 0.7 });
    expect(
      (await request(app).post(`/evaluations/${id}/viva/sessions/${session.id}/grade`)).status,
    ).toBe(202);
    await processVivaGradingJob(
      { prisma, storage, logger, ai: aiConfig, provider: grader },
      { sessionId: session.id, orgId: env.DEFAULT_ORG_ID },
      { finalAttempt: true },
    );
    const after = await request(app).get(`/evaluations/${id}/viva`);
    expect(after.body.questions[1]).toMatchObject({
      grade: 0.7,
      override: { grade: 0.7, note: 'Explained it well in person' },
    });
    expect(after.body.score.percent).toBe(53.3);
    await request(app).patch(`/evaluations/${id}/viva/questions/${q2}`).send({ grade: null });
    expect((await prisma.vivaQuestion.findUniqueOrThrow({ where: { id: q2! } })).grade).toBe(0.2);
    // Both changes to the Understanding score are audited, in order.
    const audit = await prisma.auditLog.findMany({
      where: { evaluationId: id, action: { startsWith: 'viva.' } },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual([
      'viva.grade_override',
      'viva.grade_override_removed',
    ]);
    expect(audit[0]).toMatchObject({
      note: 'Explained it well in person',
      after: { grade: 0.7 },
      subject: { evaluationId: id },
    });
    expect(q3).toBeDefined();
  });

  it('submits a session whose time ran out, and refuses expired or replaced links', async () => {
    const id = await evaluated();
    const first = await request(app).post(`/evaluations/${id}/viva/sessions`).send({});
    const t1 = first.body.token as string;
    await request(app).post(`/viva/${t1}/start`);
    // Time runs out (past the deadline and the 30 s grace).
    await prisma.vivaSession.update({
      where: { id: first.body.id },
      data: { deadlineAt: new Date(Date.now() - 31_000) },
    });
    const late = await request(app).get(`/viva/${t1}`);
    expect(late.body.status).toBe('submitted');
    expect(late.body.questions).toBeUndefined();
    expect((await request(app).put(`/viva/${t1}/answers`).send({ answers: {} })).status).toBe(409);

    // Replacing cancels the old link.
    const second = await request(app)
      .post(`/evaluations/${id}/viva/sessions`)
      .send({ replace: true, timeLimitMinutes: 10 });
    expect(second.status).toBe(201);
    expect((await request(app).get(`/viva/${t1}`)).status).toBe(404);

    // A link never opened stops working after it expires.
    await prisma.vivaSession.update({
      where: { id: second.body.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    expect((await request(app).get(`/viva/${second.body.token}`)).status).toBe(410);
    expect((await request(app).get('/viva/not-a-token')).status).toBe(400);
  });
});
