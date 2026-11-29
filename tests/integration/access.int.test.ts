/**
 * Phase 15 step 4: who sees what inside an org. Evaluators see cohorts they belong to and the
 * one-off evaluations they created; students see their own reports in the student view; admins
 * manage users, and the org always keeps an admin.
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
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signedIn, userIn } from './session';

const env = parseEnv(ServerEnvSchema, process.env);
const run = randomUUID().slice(0, 8);
const orgId = `org_access_${run}`;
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

const email = (who: string) => `${who}-${run}@access.test`;
let admin: Awaited<ReturnType<typeof signedIn>>;
let alice: Awaited<ReturnType<typeof signedIn>>;
let bob: Awaited<ReturnType<typeof signedIn>>;
let cohortId = '';
let inCohort = '';
let aliceOneOff = '';
let studentEval = '';
let otherStudentEval = '';

async function evaluation(data: {
  cohortId?: string;
  createdById?: string;
  studentRef?: string;
  name: string;
}) {
  const s = await prisma.submission.create({
    data: {
      orgId,
      submitterName: data.name,
      source: 'url',
      repoUrl: `https://github.com/acme/${data.name}`,
      cohortId: data.cohortId ?? null,
      createdById: data.createdById ?? null,
      studentRef: data.studentRef ?? null,
      evaluations: {
        create: { status: 'completed', runResult: 'running', scoreTotal: 71, scoreBand: 'good' },
      },
    },
    include: { evaluations: true },
  });
  return s.evaluations[0]!.id;
}

beforeAll(async () => {
  admin = await signedIn(app, await userIn(orgId, 'admin', email('admin')));
  alice = await signedIn(app, await userIn(orgId, 'evaluator', email('alice')));
  bob = await signedIn(app, await userIn(orgId, 'evaluator', email('bob')));
  const aliceId = (await prisma.user.findUniqueOrThrow({ where: { email: email('alice') } })).id;

  // Alice creates the cohort, so she belongs to it; Bob doesn't.
  cohortId = (
    await alice
      .post('/cohorts')
      .send({ name: `Class ${run}` })
      .expect(201)
  ).body.id;
  inCohort = await evaluation({ cohortId, name: 'in-cohort' });
  aliceOneOff = await evaluation({ createdById: aliceId, name: 'alice-one-off' });
  studentEval = await evaluation({ cohortId, studentRef: email('sam'), name: 'sam' });
  otherStudentEval = await evaluation({ cohortId, studentRef: email('kim'), name: 'kim' });
});

afterAll(async () => {
  await prisma.organization.deleteMany({ where: { id: { in: [orgId, `${orgId}_elsewhere`] } } });
  await queue.close();
  storage.destroy();
});

describe('evaluators', () => {
  it('see cohorts they belong to and nothing else', async () => {
    const mine = (await alice.get('/cohorts').expect(200)).body.items.map(
      (c: { id: string }) => c.id,
    );
    expect(mine).toContain(cohortId);
    const bobs = (await bob.get('/cohorts').expect(200)).body.items.map(
      (c: { id: string }) => c.id,
    );
    expect(bobs).not.toContain(cohortId);
    await bob.get(`/cohorts/${cohortId}`).expect(404);
    await bob.get(`/cohorts/${cohortId}/table`).expect(404);
  });

  it("see their cohorts' evaluations and their own one-offs, not anyone else's", async () => {
    await alice.get(`/evaluations/${inCohort}`).expect(200);
    await alice.get(`/evaluations/${aliceOneOff}`).expect(200);
    await bob.get(`/evaluations/${inCohort}`).expect(404);
    await bob.get(`/evaluations/${aliceOneOff}`).expect(404);
    await bob.get(`/evaluations/${inCohort}/report`).expect(404);
    await bob.get(`/evaluations/${inCohort}/score`).expect(404);
    await bob.get(`/evaluations/${inCohort}/viva`).expect(404);
    const listed = (await bob.get('/evaluations').query({ q: 'in-cohort' }).expect(200)).body.items;
    expect(listed).toHaveLength(0);
    const ids = (await admin.get('/evaluations').query({ limit: 100 }).expect(200)).body.items.map(
      (e: { id: string }) => e.id,
    );
    expect(ids).toEqual(expect.arrayContaining([inCohort, aliceOneOff]));
  });

  it('can be added to a cohort and then see it', async () => {
    await bob
      .post(`/cohorts/${cohortId}/members`)
      .send({ email: email('bob') })
      .expect(404);
    await alice
      .post(`/cohorts/${cohortId}/members`)
      .send({ email: email('bob') })
      .expect(201);
    await bob.get(`/evaluations/${inCohort}`).expect(200);
    const members = (await bob.get(`/cohorts/${cohortId}/members`).expect(200)).body.items;
    expect(members.map((m: { email: string }) => m.email).sort()).toEqual([
      email('alice'),
      email('bob'),
    ]);
    const bobId = members.find((m: { email: string }) => m.email === email('bob')).id;
    await alice.delete(`/cohorts/${cohortId}/members/${bobId}`).expect(204);
    await bob.get(`/evaluations/${inCohort}`).expect(404);
  });

  it('says why someone cannot be added to a cohort', async () => {
    const add = (who: string) =>
      alice.post(`/cohorts/${cohortId}/members`).send({ email: email(who) });

    await userIn(orgId, 'student', email('stella'));
    expect((await add('stella').expect(409)).body.error).toBe('not_staff');

    await prisma.invite.create({
      data: {
        orgId,
        email: email('ivan'),
        role: 'evaluator',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    expect((await add('ivan').expect(409)).body.error).toBe('invite_pending');

    const rita = await userIn(orgId, 'evaluator', email('rita'));
    await prisma.user.update({ where: { email: rita }, data: { removedAt: new Date() } });
    expect((await add('rita').expect(404)).body.message).toMatch(/removed/);

    expect((await add('nobody').expect(404)).body.message).toMatch(/invite them/);

    // An account in another org: neither the cohort nor an invite can take it, and both say so.
    await userIn(`${orgId}_elsewhere`, 'evaluator', email('olga'));
    expect((await add('olga').expect(409)).body.error).toBe('other_org');
    const invite = await admin
      .post('/org/invites')
      .send({ email: email('olga'), role: 'evaluator' })
      .expect(409);
    expect(invite.body.message).toMatch(/another organisation/);
  });
});

describe('students', () => {
  it('see their own reports in the student view and nothing else', async () => {
    const sam = await signedIn(app, await userIn(orgId, 'student', email('sam')));
    const list = (await sam.get('/me/reports').expect(200)).body.items;
    expect(list.map((r: { evaluationId: string }) => r.evaluationId)).toEqual([studentEval]);
    const report = (await sam.get(`/me/reports/${studentEval}`).expect(200)).body;
    expect(report.audience).toBe('student');
    await sam.get(`/me/reports/${otherStudentEval}`).expect(404);
    await sam.get(`/evaluations/${studentEval}`).expect(403);
    await alice.get('/me/reports').expect(403);
  });
});

describe('admins', () => {
  it('invite users and refuse inviting an existing account', async () => {
    const invite = await admin
      .post('/org/invites')
      .send({ email: email('new'), role: 'evaluator' });
    expect(invite.status).toBe(201);
    expect((await admin.get('/org/invites').expect(200)).body.items[0]).toMatchObject({
      email: email('new'),
      role: 'evaluator',
    });
    await admin
      .post('/org/invites')
      .send({ email: email('alice'), role: 'admin' })
      .expect(409);
    await admin.delete(`/org/invites/${invite.body.id}`).expect(204);
    await alice.get('/org/users').expect(403);
  });

  it("change roles (signing that user out) and keep the org's last admin", async () => {
    const users = (await admin.get('/org/users').expect(200)).body.items as Array<{
      id: string;
      email: string;
    }>;
    const bobId = users.find((u) => u.email === email('bob'))!.id;
    const adminId = users.find((u) => u.email === email('admin'))!.id;
    await admin.patch(`/org/users/${bobId}`).send({ role: 'admin' }).expect(200);
    // Bob's old session ended with the role change.
    await bob.get('/cohorts').expect(401);
    await admin.patch(`/org/users/${adminId}`).send({ role: 'evaluator' }).expect(409);
    const audit = await prisma.auditLog.findFirst({
      where: { orgId, action: 'user.role_changed', target: email('bob') },
    });
    expect(audit?.actorId).toBe(adminId);
  });

  it('remove users: signed out, no sign-in, but kept for the audit log', async () => {
    const users = (await admin.get('/org/users').expect(200)).body.items as Array<{
      id: string;
      email: string;
    }>;
    const aliceId = users.find((u) => u.email === email('alice'))!.id;
    await admin.delete(`/org/users/${aliceId}`).expect(204);
    await alice.get('/cohorts').expect(401);
    await signedIn(app, email('alice')).then(
      () => expect.fail('a removed user signed in'),
      () => undefined,
    );
    expect(await prisma.user.findUnique({ where: { id: aliceId } })).not.toBeNull();
    const remaining = (await admin.get('/org/users').expect(200)).body.items.map(
      (u: { email: string }) => u.email,
    );
    expect(remaining).not.toContain(email('alice'));
  });
});
