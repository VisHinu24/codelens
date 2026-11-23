/**
 * Phase 14.1: the evaluation list and a rubric chosen at submission.
 * Real Postgres, Redis and S3; nothing is processed (no worker).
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
import { parseEnv, ServerEnvSchema, type EvaluationList } from '@codelens/shared';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import yazl from 'yazl';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const app = createApp({ prisma, queue, storage, logger, orgId: env.DEFAULT_ORG_ID });
const otherOrgId = `org_${randomUUID().slice(0, 8)}`;
const otherApp = createApp({ prisma, queue, storage, logger, orgId: otherOrgId });

const marker = `list-${randomUUID().slice(0, 8)}`;
const submissionIds: string[] = [];
const rubricIds: string[] = [];

afterAll(async () => {
  await queue.obliterate({ force: true });
  await queue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  await prisma.rubric.deleteMany({ where: { id: { in: rubricIds } } });
  await prisma.organization.deleteMany({ where: { id: otherOrgId } });
  storage.destroy();
  await prisma.$disconnect();
});

const weights = {
  runnability: 19,
  functionality: 37,
  architecture: 14,
  security: 12,
  engineering: 11,
  understanding: 7,
};

async function submit(name: string, extra: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/evaluations')
    .send({ repoUrl: `https://github.com/acme/${marker}`, submitterName: name, ...extra });
  expect(res.status).toBe(202);
  submissionIds.push(res.body.submissionId);
  return res.body as { id: string; submissionId: string };
}

const zipBuffer = () =>
  new Promise<Buffer>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(Buffer.from('{"name":"x"}'), 'package.json');
    zip.end();
    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (c: Buffer) => chunks.push(c));
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
    zip.outputStream.on('error', reject);
  });

describe('GET /evaluations', () => {
  it('lists newest first, searches, filters and pages, without storage keys', async () => {
    const a = await submit('Alpha Student');
    const b = await submit('Beta Student');
    const c = await submit('Gamma Student');

    const first = await request(app).get('/evaluations').query({ q: marker, limit: 2 });
    expect(first.status).toBe(200);
    const page1 = first.body as EvaluationList;
    expect(page1.items.map((e) => e.id)).toEqual([c.id, b.id]);
    expect(page1.nextCursor).toBe(b.id);
    expect(page1.items[0]!.stages).toHaveLength(9);
    expect(JSON.stringify(page1)).not.toContain('artefacts');
    expect(page1.items[0]!.submission).not.toHaveProperty('envKeys');

    const second = await request(app)
      .get('/evaluations')
      .query({ q: marker, limit: 2, cursor: page1.nextCursor });
    expect((second.body as EvaluationList).items.map((e) => e.id)).toEqual([a.id]);
    expect((second.body as EvaluationList).nextCursor).toBeNull();

    const byName = await request(app).get('/evaluations').query({ q: 'bEtA sTuDeNt' });
    expect((byName.body as EvaluationList).items.map((e) => e.id)).toContain(b.id);

    const none = await request(app).get('/evaluations').query({ q: marker, status: 'completed' });
    expect((none.body as EvaluationList).items).toEqual([]);
    expect((await request(app).get('/evaluations').query({ status: 'nope' })).status).toBe(400);
  });

  it("does not show another org's evaluations", async () => {
    await prisma.organization.create({ data: { id: otherOrgId, name: 'Other' } });
    await submit('Private Student');
    const res = await request(otherApp).get('/evaluations').query({ q: marker });
    expect(res.status).toBe(200);
    expect((res.body as EvaluationList).items).toEqual([]);
  });
});

describe('rubric at submission', () => {
  it('applies to the evaluation and is audited', async () => {
    const { id } = await submit('Rubric Student', { rubric: { weights } });
    const row = await prisma.evaluation.findUniqueOrThrow({
      where: { id },
      include: { rubric: true, auditLogs: true },
    });
    rubricIds.push(row.rubricId!);
    expect(row.rubric?.name).toBe('Custom');
    expect(row.rubric?.weights).toMatchObject(weights);
    expect(row.rubric?.thresholds).toEqual({ excellent: 85, good: 70, average: 50 });
    expect(row.auditLogs.map((a) => a.action)).toEqual(['score.rubric_set_at_submission']);
  });

  it('works on a zip upload', async () => {
    const res = await request(app)
      .post('/evaluations')
      .field('submitterName', 'Zip Rubric')
      .field('rubric', JSON.stringify({ weights }))
      .attach('file', await zipBuffer(), 'project.zip');
    expect(res.status).toBe(202);
    submissionIds.push(res.body.submissionId);
    const row = await prisma.evaluation.findUniqueOrThrow({ where: { id: res.body.id } });
    expect(row.rubricId).not.toBeNull();
    rubricIds.push(row.rubricId!);
  });

  it('refuses bad weights before anything is created', async () => {
    const before = await prisma.submission.count();
    const res = await request(app)
      .post('/evaluations')
      .send({
        repoUrl: `https://github.com/acme/${marker}`,
        submitterName: 'Too Much Viva',
        rubric: { weights: { ...weights, understanding: 100 } },
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_weights');
    expect(await prisma.submission.count()).toBe(before);
  });
});
