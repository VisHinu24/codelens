/**
 * Phase 15 DPDP pieces: students see a privacy notice with the college's contact on their viva
 * and report pages; AI is off for an org that turns it off and for cohorts with minors.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { aiBlockedReason } from '@codelens/worker/ai-allowed';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signedIn, userIn } from './session';

const env = parseEnv(ServerEnvSchema, process.env);
const run = randomUUID().slice(0, 8);
const orgId = `org_dpdp_${run}`;
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({
  redisUrl: env.REDIS_URL,
  prefix: `test-${run}`,
  attempts: 1,
});
const app = createApp({
  prisma,
  queue,
  storage,
  logger: createLogger('test', { level: 'silent' }),
  orgId,
});
const email = (who: string) => `${who}-${run}@dpdp.test`;
const CONTACT = 'Data officer, dpo@college.test';

let admin: Awaited<ReturnType<typeof signedIn>>;
let evaluationId = '';
let cohortId = '';

beforeAll(async () => {
  admin = await signedIn(app, await userIn(orgId, 'admin', email('admin')));
  await admin
    .patch('/org/settings')
    .send({ grievanceContact: CONTACT, sourceRetentionDays: 14, lawfulBasis: 'legitimate_use' })
    .expect(200);
  cohortId = (
    await admin
      .post('/cohorts')
      .send({ name: `DPDP ${run}` })
      .expect(201)
  ).body.id;
  const s = await prisma.submission.create({
    data: {
      orgId,
      cohortId,
      submitterName: 'Notice Student',
      studentRef: email('student'),
      source: 'url',
      repoUrl: 'https://github.com/acme/notice',
      evaluations: { create: { status: 'completed', runResult: 'running', scoreTotal: 60 } },
    },
    include: { evaluations: true },
  });
  evaluationId = s.evaluations[0]!.id;
  await prisma.vivaQuestion.create({
    data: {
      evaluationId,
      position: 1,
      question: 'Why?',
      expectedAnswer: 'Because',
      codeRef: { file: 'a.js', line: 1, endLine: 1 },
      difficulty: 'easy',
    },
  });
});

afterAll(async () => {
  await prisma.organization.delete({ where: { id: orgId } });
  await queue.close();
  storage.destroy();
});

const expected = {
  organization: `Test org ${orgId}`,
  grievanceContact: CONTACT,
  lawfulBasis: 'legitimate_use',
  sourceRetentionDays: 14,
  aiUsed: true,
};

describe('privacy notice', () => {
  it("is on the student's viva page, with the college's contact", async () => {
    const session = await admin
      .post(`/evaluations/${evaluationId}/viva/sessions`)
      .send({ timeLimitMinutes: 10 })
      .expect(201);
    const viva = await request(app).get(`/viva/${session.body.token}`).expect(200);
    expect(viva.body.privacy).toEqual(expected);
  });

  it('is on student share links and their own report, not on reviewer links', async () => {
    const student = await admin
      .post(`/evaluations/${evaluationId}/shares`)
      .send({ audience: 'student' })
      .expect(201);
    expect((await request(app).get(student.body.path).expect(200)).body.privacy).toEqual(expected);
    const reviewer = await admin
      .post(`/evaluations/${evaluationId}/shares`)
      .send({ audience: 'reviewer' })
      .expect(201);
    expect((await request(app).get(reviewer.body.path).expect(200)).body.privacy).toBeUndefined();

    const me = await signedIn(app, await userIn(orgId, 'student', email('student')));
    expect((await me.get(`/me/reports/${evaluationId}`).expect(200)).body.privacy).toEqual(
      expected,
    );
  });
});

describe('AI use', () => {
  it('is off for a cohort with minors, and says so in the notice', async () => {
    const submission = { orgId, cohortId };
    expect(await aiBlockedReason(prisma, submission)).toBeNull();
    await admin.patch(`/cohorts/${cohortId}`).send({ includesMinors: true }).expect(200);
    expect(await aiBlockedReason(prisma, submission)).toMatch(/under 18/);
    const session = await admin
      .post(`/evaluations/${evaluationId}/viva/sessions`)
      .send({ timeLimitMinutes: 10, replace: true })
      .expect(201);
    expect((await request(app).get(`/viva/${session.body.token}`)).body.privacy.aiUsed).toBe(false);
    await admin.patch(`/cohorts/${cohortId}`).send({ includesMinors: false }).expect(200);
  });

  it('is off when the org turns it off', async () => {
    await admin.patch('/org/settings').send({ aiAllowed: false }).expect(200);
    expect(await aiBlockedReason(prisma, { orgId, cohortId: null })).toMatch(/turned off/);
    await admin.patch('/org/settings').send({ aiAllowed: true }).expect(200);
  });
});
