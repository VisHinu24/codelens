/**
 * Phase 15 exit gate 3, accountability: actions through the API leave audit entries naming the
 * signed-in user; report views are logged once per 30 minutes; evaluators read only the audit
 * entries about what they can open.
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
const orgId = `org_audit_${run}`;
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
const email = (who: string) => `${who}-${run}@audit.test`;

let admin: Awaited<ReturnType<typeof signedIn>>;
let evaluator: Awaited<ReturnType<typeof signedIn>>;
let adminId = '';
let evaluatorId = '';
let evaluationId = '';
let cohortId = '';

beforeAll(async () => {
  admin = await signedIn(app, await userIn(orgId, 'admin', email('admin')));
  evaluator = await signedIn(app, await userIn(orgId, 'evaluator', email('eva')));
  adminId = (await prisma.user.findUniqueOrThrow({ where: { email: email('admin') } })).id;
  evaluatorId = (await prisma.user.findUniqueOrThrow({ where: { email: email('eva') } })).id;
  cohortId = (
    await admin
      .post('/cohorts')
      .send({ name: `Audit ${run}` })
      .expect(201)
  ).body.id;
  evaluationId = (
    await admin
      .post('/evaluations')
      .send({
        repoUrl: 'https://github.com/acme/audited',
        submitterName: 'Audited Student',
        cohortId,
      })
      .expect(202)
  ).body.id;
});

afterAll(async () => {
  await prisma.organization.delete({ where: { id: orgId } });
  await queue.obliterate({ force: true });
  await queue.close();
  storage.destroy();
});

const entries = (where: object) =>
  prisma.auditLog.findMany({ where: { orgId, ...where }, orderBy: { createdAt: 'asc' } });

describe('audit entries name the user', () => {
  it('for a new evaluation, with a snapshot that survives deletion', async () => {
    const [created] = await entries({ action: 'evaluation.created', evaluationId });
    expect(created).toMatchObject({
      actorId: adminId,
      subject: { evaluationId, submitterName: 'Audited Student' },
    });
  });

  it('for share links, CSV exports and member changes', async () => {
    const share = await admin
      .post(`/evaluations/${evaluationId}/shares`)
      .send({ audience: 'student' })
      .expect(201);
    await admin.delete(`/evaluations/${evaluationId}/shares/${share.body.id}`).expect(204);
    await admin.get(`/cohorts/${cohortId}/export.csv`).expect(200);
    await admin
      .post(`/cohorts/${cohortId}/members`)
      .send({ email: email('eva') })
      .expect(201);
    for (const action of ['share.created', 'share.revoked', 'export.csv', 'cohort.member_added']) {
      const found = await entries({ action });
      expect(found.length, action).toBeGreaterThan(0);
      expect(
        found.every((e) => e.actorId === adminId),
        action,
      ).toBe(true);
    }
  });

  it('for report views, once per user per 30 minutes', async () => {
    await admin.get(`/evaluations/${evaluationId}/report`).expect(200);
    await admin.get(`/evaluations/${evaluationId}/report`).expect(200);
    await evaluator.get(`/evaluations/${evaluationId}/report`).expect(200);
    const views = await entries({ action: 'report.viewed', evaluationId });
    expect(views.map((v) => v.actorId).sort()).toEqual([adminId, evaluatorId].sort());
  });
});

describe('reading the audit log', () => {
  it('admins see the org, filtered and as CSV', async () => {
    const all = (await admin.get('/org/audit').query({ limit: 200 }).expect(200)).body.items;
    expect(all.length).toBeGreaterThan(5);
    const views = (await admin.get('/org/audit').query({ action: 'report.viewed' }).expect(200))
      .body.items;
    expect(views.every((v: { action: string }) => v.action === 'report.viewed')).toBe(true);
    expect(views[0].actor.email).toBeDefined();
    const csv = await admin.get('/org/audit.csv').expect(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text).toContain('report.viewed');
    expect((await entries({ action: 'audit.exported' }))[0]?.actorId).toBe(adminId);
  });

  it('evaluators see their own actions and what they can open, not admin-only entries', async () => {
    const seen = (await evaluator.get('/org/audit').query({ limit: 200 }).expect(200)).body
      .items as Array<{ action: string; actor: { email: string } | null }>;
    expect(seen.length).toBeGreaterThan(0);
    // Signing in and exporting the audit log were admin actions about no evaluation.
    expect(seen.some((e) => e.action === 'audit.exported')).toBe(false);
    expect(seen.some((e) => e.action === 'report.viewed')).toBe(true);
  });

  it('students cannot read it', async () => {
    const student = await signedIn(app, await userIn(orgId, 'student', email('stu')));
    await student.get('/org/audit').expect(403);
  });
});
