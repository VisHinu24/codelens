/**
 * Phase 15 exit gate 4, retention: with the window at 1 day and at 0, no source, zip, AST index
 * or full viva code is left in storage or the database, and the report still renders. Also
 * deletion through the API and an erasure request.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import { buildReport, retentionSweep } from '@codelens/report';
import {
  createEvaluationQueue,
  createLogger,
  createReportsQueue,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import { aiCachePrefix, artefactKeys, parseEnv, ServerEnvSchema } from '@codelens/shared';
import { processReportsJob, queueImmediatePurge } from '@codelens/worker/reports';
import type { Job } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { signedIn, userIn } from './session';

const env = parseEnv(ServerEnvSchema, process.env);
const run = randomUUID().slice(0, 8);
const orgId = `org_ret_${run}`;
const storage = createStorage(storageConfigFromEnv(env));
const logger = createLogger('test', { level: 'silent' });
const queue = createEvaluationQueue({
  redisUrl: env.REDIS_URL,
  prefix: `test-${run}`,
  attempts: 1,
});
const reportsQueue = createReportsQueue({ redisUrl: env.REDIS_URL, prefix: `test-${run}` });
const app = createApp({ prisma, queue, storage, logger, orgId });
const deps = { prisma, storage };
const DAY = 86_400_000;
const email = (who: string) => `${who}-${run}@retention.test`;

/** An evaluation with every kind of stored file, finished `ageMs` ago. */
async function seeded(ageMs: number, opts: { studentRef?: string; vivaOpen?: boolean } = {}) {
  const commit = randomUUID().replace(/-/g, '').slice(0, 12);
  const zipKey = `${orgId}/uploads/${randomUUID()}/source.zip`;
  await storage.upload(zipKey, Buffer.from('PK zip'), 'application/zip');
  const s = await prisma.submission.create({
    data: {
      orgId,
      submitterName: opts.studentRef ? 'Erased Student' : 'Kept Student',
      studentRef: opts.studentRef ?? null,
      source: 'zip',
      zipKey,
      commitSha: commit,
      evaluations: {
        create: {
          status: 'completed',
          runResult: 'running',
          scoreTotal: 70,
          scoreBand: 'good',
          finishedAt: new Date(Date.now() - ageMs),
        },
      },
    },
    include: { evaluations: true },
  });
  const id = s.evaluations[0]!.id;
  const k = artefactKeys(orgId, id);
  await storage.putJson(k.astIndex('server.js.json'), { source: 'const secret = 1' });
  await storage.putJson(k.staticFile('import-graph.json'), { edges: [] });
  await storage.putJson(k.staticFile('report.json'), { metrics: { files: 3 } });
  await storage.putJson(k.staticFile('evidence.json'), []);
  await storage.putJson(k.runtimeFile('run.json'), {
    status: 'running',
    label: 'Running',
    causes: [],
  });
  await storage.putJson(`${aiCachePrefix(orgId)}${commit}/reply.json`, { text: 'cached' });
  await prisma.vivaQuestion.create({
    data: {
      evaluationId: id,
      position: 1,
      question: 'Why?',
      expectedAnswer: 'Because',
      codeRef: { file: 'server.js', line: 1, endLine: 3 },
      difficulty: 'easy',
      code: '1  const secret = 1',
    },
  });
  if (opts.vivaOpen) {
    await prisma.vivaSession.create({
      data: {
        evaluationId: id,
        tokenHash: randomUUID(),
        timeLimitSec: 600,
        status: 'open',
        expiresAt: new Date(Date.now() + DAY),
      },
    });
  }
  return { id, submissionId: s.id, zipKey, commit, keys: k };
}

async function sourceLeft(x: Awaited<ReturnType<typeof seeded>>) {
  const [ast, staticFiles, cache, zip, sub, q] = await Promise.all([
    storage.list(x.keys.astIndexDir),
    storage.list(`${x.keys.root}/static/`),
    storage.list(`${aiCachePrefix(orgId)}${x.commit}/`),
    storage.exists(x.zipKey),
    prisma.submission.findUnique({ where: { id: x.submissionId } }),
    prisma.vivaQuestion.findFirst({ where: { evaluationId: x.id } }),
  ]);
  return {
    ast: ast.length,
    staticFiles: staticFiles.map((key) => key.slice(key.lastIndexOf('/') + 1)).sort(),
    cache: cache.length,
    zip,
    zipKey: sub?.zipKey ?? null,
    vivaCode: q?.code ?? null,
  };
}

const setDays = (days: number) =>
  prisma.organization.update({
    where: { id: orgId },
    data: { settings: { sourceRetentionDays: days } },
  });

beforeAll(async () => {
  await prisma.organization.create({ data: { id: orgId, name: 'Retention org' } });
});

afterAll(async () => {
  await prisma.organization.delete({ where: { id: orgId } });
  await reportsQueue.obliterate({ force: true });
  await reportsQueue.close();
  await queue.close();
  storage.destroy();
});

describe('retention window of 1 day', () => {
  it('removes source past the window, keeps the report, and is audited', async () => {
    await setDays(1);
    const old = await seeded(2 * DAY);
    const fresh = await seeded(2 * 3_600_000);
    const before = await buildReport({ ...deps, orgId }, old.id, 'evaluator');

    const counts = await retentionSweep(deps);
    expect(counts[orgId]?.evaluations).toBe(1);
    expect(await sourceLeft(old)).toEqual({
      ast: 0,
      staticFiles: ['evidence.json', 'report.json'],
      cache: 0,
      zip: false,
      zipKey: null,
      vivaCode: '',
    });
    expect(
      (await prisma.evaluation.findUniqueOrThrow({ where: { id: old.id } })).sourcePurgedAt,
    ).not.toBeNull();
    // Still inside its window: untouched.
    expect((await sourceLeft(fresh)).ast).toBe(1);

    const after = await buildReport({ ...deps, orgId }, old.id, 'evaluator');
    expect(after?.verdict).toEqual(before?.verdict);
    const entry = await prisma.auditLog.findFirst({ where: { orgId, action: 'retention.purged' } });
    expect(entry).toMatchObject({ actorId: null, after: { evaluations: 1, retentionDays: 1 } });

    // Running again changes nothing.
    expect((await retentionSweep(deps))[orgId]?.evaluations).toBe(0);
  });
});

describe('retention window of 0', () => {
  it('removes source as soon as the run is done (worker job)', async () => {
    await setDays(0);
    const x = await seeded(0);
    await queueImmediatePurge({ prisma, reportsQueue }, x.id);
    const job = await reportsQueue.getJob(`retention-${x.id}`);
    expect(job?.data).toEqual({ kind: 'retention', evaluationId: x.id });
    await processReportsJob(
      { prisma, storage, logger, reportsQueue } as never,
      { data: job!.data, attemptsMade: 0, opts: {} } as unknown as Job,
    );
    expect(await sourceLeft(x)).toMatchObject({ ast: 0, zip: false, cache: 0, vivaCode: '' });
  });

  it('keeps viva code while a viva link can still be answered, then removes it', async () => {
    await setDays(0);
    const x = await seeded(0, { vivaOpen: true });
    await retentionSweep(deps);
    const left = await sourceLeft(x);
    expect(left).toMatchObject({ ast: 0, zip: false, vivaCode: '1  const secret = 1' });
    expect(
      (await prisma.evaluation.findUniqueOrThrow({ where: { id: x.id } })).sourcePurgedAt,
    ).toBeNull();

    await prisma.vivaSession.updateMany({
      where: { evaluationId: x.id },
      data: { status: 'graded' },
    });
    await retentionSweep(deps);
    expect((await sourceLeft(x)).vivaCode).toBe('');
  });
});

describe('deletion and erasure', () => {
  it('deletes an evaluation with all its files; the audit entry stays, unlinked', async () => {
    const admin = await signedIn(app, await userIn(orgId, 'admin', email('admin')));
    const x = await seeded(DAY);
    await admin.delete(`/evaluations/${x.id}`).expect(200);
    expect(await storage.list(`${x.keys.root}/`)).toEqual([]);
    expect(await storage.exists(x.zipKey)).toBe(false);
    expect(await prisma.submission.findUnique({ where: { id: x.submissionId } })).toBeNull();
    const entry = await prisma.auditLog.findFirstOrThrow({
      where: { orgId, action: 'evaluation.deleted' },
    });
    expect(entry).toMatchObject({ evaluationId: null, subject: { evaluationId: x.id } });
  });

  it("erases a student's data and keeps only a pseudonym in the audit log", async () => {
    const admin = await signedIn(app, await userIn(orgId, 'admin', email('admin')));
    const ref = email('student');
    const a = await seeded(DAY, { studentRef: ref });
    const b = await seeded(DAY, { studentRef: ref.toUpperCase() });
    await userIn(orgId, 'student', ref);
    await admin.get(`/evaluations/${a.id}/report`).expect(200);

    const res = await admin.post('/org/erasure').send({ studentRef: ref }).expect(200);
    expect(res.body).toMatchObject({ submissions: 2, evaluations: 2, accounts: 1 });
    expect(res.body.pseudonym).toMatch(/^Student [0-9a-f]{8}$/);
    for (const x of [a, b]) {
      expect(await prisma.evaluation.findUnique({ where: { id: x.id } })).toBeNull();
      expect(await storage.list(`${x.keys.root}/`)).toEqual([]);
    }
    const views = await prisma.auditLog.findMany({ where: { orgId, action: 'report.viewed' } });
    const json = JSON.stringify(views.map((v) => v.subject));
    expect(json).not.toContain('Erased Student');
    expect(json).toContain(res.body.pseudonym);
    expect(await prisma.user.findUnique({ where: { email: ref } })).toBeNull();
  });

  it('validates the retention setting and keeps it for admins', async () => {
    const admin = await signedIn(app, await userIn(orgId, 'admin', email('admin')));
    const evaluator = await signedIn(app, await userIn(orgId, 'evaluator', email('eva')));
    await admin.patch('/org/settings').send({ sourceRetentionDays: 400 }).expect(400);
    const ok = await admin.patch('/org/settings').send({ sourceRetentionDays: 7 }).expect(200);
    expect(ok.body.sourceRetentionDays).toBe(7);
    await evaluator.patch('/org/settings').send({ sourceRetentionDays: 0 }).expect(403);
    await evaluator.post('/org/erasure').send({ studentRef: 'x@y.z' }).expect(403);
    const changed = await prisma.auditLog.findFirst({
      where: { orgId, action: 'org.settings_changed' },
    });
    expect(changed?.after).toMatchObject({ changed: { sourceRetentionDays: { to: 7 } } });
  });
});
