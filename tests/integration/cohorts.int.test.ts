/**
 * Phase 14.3 against real Postgres, Redis and S3: cohorts, bulk add, cohort re-scoring, CSV,
 * PDF, read-only links and webhook endpoints.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import { rescore } from '@codelens/scoring';
import {
  createEvaluationQueue,
  createLogger,
  createReportsQueue,
  createStorage,
  secretBox,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema, type CohortRow, type ReportView } from '@codelens/shared';
import { createReportsWorker } from '@codelens/worker/reports';
import { existsSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const reportsQueue = createReportsQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const secrets = secretBox(randomBytes(32).toString('base64'));
const worker = createReportsWorker({
  deps: { prisma, storage, logger, reportsQueue, secrets },
  redisUrl: env.REDIS_URL,
  prefix,
});
const app = createApp({ prisma, queue, reportsQueue, storage, logger, secrets, orgId });

const name = `Cohort ${randomUUID().slice(0, 8)}`;
const CATEGORIES = ['runnability', 'functionality', 'architecture', 'security', 'engineering'];
const NOTE = 'CANARY_OVERRIDE_NOTE';
let cohortId = '';
let high = '';
let low = '';
const rubricIds = new Set<string>();

async function scored(cid: string, who: string, ref: string | null, raw: number) {
  const s = await prisma.submission.create({
    data: {
      orgId,
      cohortId: cid,
      submitterName: who,
      studentRef: ref,
      source: 'url',
      repoUrl: `https://github.com/acme/${randomUUID().slice(0, 8)}`,
      evaluations: {
        create: {
          status: 'completed',
          runResult: 'running',
          stage: 'scoring',
          stageStatuses: {},
        },
      },
    },
    include: { evaluations: true },
  });
  const id = s.evaluations[0]!.id;
  await prisma.score.createMany({
    data: CATEGORIES.map((category) => ({
      evaluationId: id,
      category: category as 'security',
      raw: category === 'security' ? raw / 2 : raw,
      weight: 0,
      weighted: 0,
      rubricVersion: 0,
      details: { formula: 'x', parts: [], deductions: [], evidence: [] },
    })),
  });
  await rescore(prisma, id);
  return id;
}

async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string) {
  for (let i = 0; i < 200; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what} did not finish`);
}

const table = async (query: Record<string, string> = {}) =>
  (await request(app).get(`/cohorts/${cohortId}/table`).query(query)).body as {
    rows: CohortRow[];
    total: number;
  };

beforeAll(async () => {
  const res = await request(app).post('/cohorts').send({ name, deadline: '2026-12-01T00:00:00Z' });
  expect(res.status).toBe(201);
  cohortId = res.body.id;
  high = await scored(cohortId, 'High Student', 'high@college.edu', 90);
  low = await scored(cohortId, '=Low Student', 'roll-2', 50);
});

afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await reportsQueue.obliterate({ force: true });
  await reportsQueue.close();
  await prisma.submission.deleteMany({ where: { cohortId } });
  await prisma.auditLog.deleteMany({ where: { target: cohortId } });
  await prisma.cohort.deleteMany({ where: { id: cohortId } });
  await prisma.rubric.deleteMany({ where: { id: { in: [...rubricIds] } } });
  await prisma.webhookEndpoint.deleteMany({ where: { orgId, url: { contains: 'codelens-test' } } });
  storage.destroy();
  await prisma.$disconnect();
});

describe('cohorts', () => {
  it('lists a cohort with stats and a sorted, filtered table', async () => {
    const list = await request(app).get('/cohorts');
    const mine = list.body.items.find((c: { id: string }) => c.id === cohortId);
    expect(mine.stats).toMatchObject({ submissions: 2, scored: 2, runsAutomatically: 2 });
    expect((await table()).rows.map((r) => r.submitterName)).toEqual([
      'High Student',
      '=Low Student',
    ]);
    expect((await table({ sort: 'total', dir: 'asc' })).rows[0]!.submitterName).toBe(
      '=Low Student',
    );
    expect((await table({ q: 'roll-2' })).total).toBe(1);
    expect((await table({ band: 'average' })).total).toBe(0);
  });

  it('bulk add reports every row and does not add duplicates', async () => {
    const row = { submitterName: 'Bulk One', repoUrl: 'https://github.com/acme/bulk-one' };
    const res = await request(app)
      .post(`/cohorts/${cohortId}/submissions`)
      .send({ rows: [row, row, { submitterName: 'Bad', repoUrl: 'https://evil.test/a/b' }] });
    expect(res.status).toBe(207);
    expect(res.body).toMatchObject({ created: 1, skipped: 1, invalid: 1, failed: 0 });
    const again = await request(app)
      .post(`/cohorts/${cohortId}/submissions`)
      .send({ rows: [row] });
    expect(again.body).toMatchObject({ created: 0, skipped: 1 });
    await queue.drain();
    await prisma.submission.deleteMany({ where: { cohortId, submitterName: 'Bulk One' } });
  });

  it('re-scores the whole cohort without changing overrides', async () => {
    await request(app)
      .put(`/evaluations/${low}/score/categories/runnability`)
      .send({ raw: 80, note: NOTE })
      .expect(200);
    const before = (await table()).rows.find((r) => r.evaluationId === high)!.total!;
    const weights = {
      runnability: 5,
      functionality: 5,
      architecture: 5,
      security: 80,
      engineering: 5,
      understanding: 0,
    };
    const res = await request(app).put(`/cohorts/${cohortId}/rubric`).send({ weights });
    expect(res.status).toBe(202);
    const cohort = await prisma.cohort.findUniqueOrThrow({ where: { id: cohortId } });
    rubricIds.add(cohort.rubricId!);
    const done = await until(
      async () => (await request(app).get(`/cohorts/${cohortId}/rescore`)).body.rescore,
      (r) => r.status === 'completed',
      're-score',
    );
    expect(done).toMatchObject({ total: 2, done: 2, failed: 0 });
    const after = (await table()).rows;
    const h = after.find((r) => r.evaluationId === high)!;
    expect(h.total).toBeLessThan(before);
    const l = after.find((r) => r.evaluationId === low)!;
    expect(l.adjusted).toBe(true);
    expect(l.scores.runnability).toBe(80);
    const audit = await prisma.auditLog.findFirst({
      where: { action: 'cohort.rubric_changed', target: cohortId },
    });
    expect(audit).not.toBeNull();
  });

  it('refuses bad weights', async () => {
    const res = await request(app)
      .put(`/cohorts/${cohortId}/rubric`)
      .send({
        weights: {
          runnability: 1,
          functionality: 1,
          architecture: 1,
          security: 1,
          engineering: 1,
          understanding: 90,
        },
      });
    expect(res.status).toBe(400);
  });

  it('keeps another org out', async () => {
    const other = createApp({ prisma, queue, storage, logger, orgId: 'org_other' });
    expect((await request(other).get(`/cohorts/${cohortId}`)).status).toBe(404);
    expect((await request(other).get(`/cohorts/${cohortId}/table`)).status).toBe(404);
    expect((await request(other).get(`/cohorts/${cohortId}/export.csv`)).status).toBe(404);
  });
});

describe('a full class', () => {
  it('loads, filters, sorts and exports 200 submissions', async () => {
    const big = await prisma.cohort.create({ data: { orgId, name: `${name} large` } });
    try {
      for (let i = 0; i < 200; i++) {
        await prisma.submission.create({
          data: {
            orgId,
            cohortId: big.id,
            submitterName: `Student ${String(i).padStart(3, '0')}`,
            source: 'url',
            repoUrl: `https://github.com/acme/large-${i}`,
            evaluations: {
              create: {
                status: 'completed',
                runResult: i % 5 ? 'running' : 'failed',
                scoreTotal: i % 101,
                scoreBand: i % 101 >= 70 ? 'good' : 'average',
                scoredAt: new Date(),
              },
            },
          },
        });
      }
      const started = Date.now();
      const all = await request(app).get(`/cohorts/${big.id}/table`).query({ limit: 500 });
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(all.body.total).toBe(200);
      const totals = (all.body.rows as CohortRow[]).map((r) => r.total!);
      expect(totals).toEqual([...totals].sort((a, b) => b - a));
      const failed = await request(app).get(`/cohorts/${big.id}/table`).query({ run: 'failed' });
      expect(failed.body.total).toBe(40);
      const csv = await request(app).get(`/cohorts/${big.id}/export.csv`);
      expect(csv.text.trim().split('\r\n')).toHaveLength(201);
    } finally {
      await prisma.submission.deleteMany({ where: { cohortId: big.id } });
      await prisma.cohort.delete({ where: { id: big.id } });
    }
  }, 60_000);
});

describe('exports', () => {
  it('exports grades, with spreadsheet formulas neutralised', async () => {
    const res = await request(app).get(`/cohorts/${cohortId}/export.csv`);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('-grades.csv');
    expect(res.text).toContain("'=Low Student");
    const { rows } = await table();
    expect(res.text).toContain(String(rows[0]!.total));
  });

  it('exports LMS formats with only the students it can match', async () => {
    const classroom = await request(app)
      .get(`/cohorts/${cohortId}/export.csv`)
      .query({ format: 'classroom' });
    expect(classroom.text).toContain('high@college.edu');
    expect(classroom.text).not.toContain('roll-2');
    expect(classroom.headers['x-codelens-left-out']).toBe('1');
    const moodle = await request(app)
      .get(`/cohorts/${cohortId}/export.csv`)
      .query({ format: 'moodle' });
    expect(moodle.text).toContain('roll-2');
  });

  const hasBrowser =
    !!process.env.PDF_CHROMIUM_PATH ||
    existsSync('C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe') ||
    existsSync('C:/Program Files/Google/Chrome/Application/chrome.exe') ||
    existsSync('/usr/bin/google-chrome');

  it.runIf(hasBrowser)(
    'renders a PDF, and reuses it while the report is unchanged',
    async () => {
      const start = await request(app).post(`/evaluations/${high}/report/pdf`);
      expect([200, 202]).toContain(start.status);
      const done = await until(
        async () => (await request(app).get(`/evaluations/${high}/report/pdf`)).body,
        (r) => r.status === 'completed' || r.status === 'failed',
        'PDF',
      );
      expect(done).toMatchObject({ status: 'completed' });
      const file = await request(app)
        .get(`/evaluations/${high}/report/pdf/download`)
        .buffer(true)
        .parse((res, cb) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => cb(null, Buffer.concat(chunks)));
        });
      expect(file.headers['content-type']).toBe('application/pdf');
      expect((file.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');
      const again = await request(app).post(`/evaluations/${high}/report/pdf`);
      expect(again.status).toBe(200);
      expect(again.body.id).toBe(done.id);
    },
    60_000,
  );

  it('refuses a download before the PDF exists', async () => {
    expect((await request(app).get(`/evaluations/${low}/report/pdf/download`)).status).toBe(409);
  });
});

describe('read-only links', () => {
  it('opens only that audience view, and stores only a hash', async () => {
    const res = await request(app)
      .post(`/evaluations/${low}/shares`)
      .send({ audience: 'student', expiresInDays: 7 });
    expect(res.status).toBe(201);
    const { token, id } = res.body;
    const row = await prisma.reportShare.findUniqueOrThrow({ where: { id } });
    expect(row.tokenHash).not.toContain(token);
    const open = await request(app).get(`/shared/${token}`);
    expect(open.status).toBe(200);
    expect(open.headers['referrer-policy']).toBe('no-referrer');
    expect(open.headers['x-robots-tag']).toContain('noindex');
    const report = open.body as ReportView;
    expect(report.audience).toBe('student');
    expect(JSON.stringify(report)).not.toContain(NOTE);
    const listed = await request(app).get(`/evaluations/${low}/shares`);
    expect(JSON.stringify(listed.body)).not.toContain(token);
    expect(listed.body.items[0].viewCount).toBe(1);
  });

  it('shows the reviewer the override note', async () => {
    const res = await request(app)
      .post(`/evaluations/${low}/shares`)
      .send({ audience: 'reviewer' });
    const open = await request(app).get(`/shared/${res.body.token}`);
    expect(JSON.stringify(open.body)).toContain(NOTE);
  });

  it('answers the same for unknown, expired and revoked links', async () => {
    const unknown = await request(app).get(`/shared/${randomBytes(32).toString('base64url')}`);
    const a = await request(app).post(`/evaluations/${low}/shares`).send({ audience: 'student' });
    await request(app).delete(`/evaluations/${low}/shares/${a.body.id}`).expect(204);
    const revoked = await request(app).get(`/shared/${a.body.token}`);
    const b = await request(app).post(`/evaluations/${low}/shares`).send({ audience: 'student' });
    await prisma.reportShare.update({
      where: { id: b.body.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const expired = await request(app).get(`/shared/${b.body.token}`);
    for (const r of [unknown, revoked, expired]) {
      expect(r.status).toBe(404);
      expect(r.body).toEqual(unknown.body);
    }
  });
});

describe('webhooks', () => {
  it('refuses private and non-https addresses', async () => {
    for (const url of [
      'http://example.com/hook',
      'https://127.0.0.1/hook',
      'https://169.254.169.254/latest',
      'https://localhost/hook',
    ]) {
      const res = await request(app).post('/webhooks').send({ url });
      expect(res.status, url).toBe(400);
      expect(res.body.error).toBe('invalid_url');
    }
  });

  it('stores the secret encrypted and shows it once', async () => {
    const res = await request(app)
      .post('/webhooks')
      .send({ url: 'https://8.8.8.8/codelens-test', events: ['evaluation.completed'] });
    expect(res.status).toBe(201);
    expect(res.body.secret).toMatch(/^whsec_/);
    const row = await prisma.webhookEndpoint.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.secretSealed).not.toContain(res.body.secret);
    const list = await request(app).get('/webhooks');
    expect(JSON.stringify(list.body)).not.toContain(res.body.secret);
    await request(app).delete(`/webhooks/${res.body.id}`).expect(204);
  });
});
