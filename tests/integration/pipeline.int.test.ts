/**
 * End-to-end pipeline tests against real Postgres, Redis and S3 (docker compose).
 * The API app and a worker run in-process on a private queue prefix, so a dev
 * worker running alongside never picks up these jobs.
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
import { parseEnv, ServerEnvSchema, STAGES, type EvaluationView } from '@codelens/shared';
import { createPipelineWorker, type StageHandlers } from '@codelens/worker/pipeline';
import { stubHandlers } from '@codelens/worker/stages';
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const handlers: StageHandlers = { ...stubHandlers };
const worker = createPipelineWorker({
  deps: { prisma, storage, queue, logger, handlers },
  redisUrl: env.REDIS_URL,
  prefix,
  concurrency: 4,
});
const app = createApp({ prisma, queue, storage, logger, orgId: env.DEFAULT_ORG_ID });

const submissionIds: string[] = [];

afterEach(() => {
  Object.assign(handlers, stubHandlers);
});

afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  storage.destroy();
  await prisma.$disconnect();
});

async function submitUrl(body: Record<string, unknown> = {}) {
  const res = await request(app)
    .post('/evaluations')
    .send({ repoUrl: 'https://github.com/acme/shop', submitterName: 'Test Student', ...body });
  expect(res.status).toBe(202);
  submissionIds.push(res.body.submissionId);
  return res.body.id as string;
}

async function waitForStatus(id: string, statuses: string[], timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app).get(`/evaluations/${id}`);
    if (statuses.includes(res.body.status)) return res.body as EvaluationView;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Evaluation ${id} did not reach ${statuses.join('/')} in ${timeoutMs} ms`);
}

const stage = (view: EvaluationView, name: string) => view.stages.find((s) => s.name === name)!;

describe('pipeline', () => {
  it('runs a URL submission through every stub stage to completed', async () => {
    const id = await submitUrl({ branch: 'main' });
    const view = await waitForStatus(id, ['completed', 'failed']);

    expect(view.status).toBe('completed');
    expect(view.durationMs).toBeGreaterThanOrEqual(0);
    expect(view.submission).toMatchObject({
      source: 'url',
      repoUrl: 'https://github.com/acme/shop',
      branch: 'main',
    });
    expect(view.stages.map((s) => s.name)).toEqual([...STAGES]);

    for (const s of view.stages) {
      if (s.name === 'viva') {
        expect(s.state).toBe('skipped');
        continue;
      }
      expect(s.state).toBe('completed');
      expect(s.durationMs).toBeGreaterThanOrEqual(0);
      // Artefact key is stored in Postgres and the object exists in S3.
      const key = s.artefacts!.result!;
      expect(key).toMatch(new RegExp(`^${env.DEFAULT_ORG_ID}/${id}/stages/${s.name}\\.json$`));
      expect(await storage.getJson(key)).toMatchObject({ stage: s.name, evaluationId: id });
    }
  });

  it('keeps earlier stage results when a stage crashes, then resumes from it', async () => {
    let runtimeRuns = 0;
    handlers.runtime = async () => {
      runtimeRuns++;
      throw new Error('simulated crash in runtime');
    };

    const id = await submitUrl();
    const failed = await waitForStatus(id, ['failed', 'completed']);

    expect(failed.status).toBe('failed');
    expect(stage(failed, 'runtime')).toMatchObject({
      state: 'failed',
      error: 'simulated crash in runtime',
    });
    for (const name of ['ingest', 'static_analysis', 'setup']) {
      expect(stage(failed, name).state).toBe('completed');
      const key = stage(failed, name).artefacts!.result!;
      expect(await storage.exists(key)).toBe(true);
    }
    for (const name of ['api_test', 'understanding', 'quality_review', 'viva', 'scoring']) {
      expect(stage(failed, name).state).toBe('pending');
    }
    const ingestFinishedAt = stage(failed, 'ingest').finishedAt;

    // Fix the stage and resume: only runtime onwards should run.
    handlers.runtime = stubHandlers.runtime;
    const retry = await request(app).post(`/evaluations/${id}/retry`);
    expect(retry.status).toBe(202);
    expect(retry.body.resumeFrom).toBe('runtime');

    const done = await waitForStatus(id, ['completed', 'failed']);
    expect(done.status).toBe('completed');
    expect(stage(done, 'ingest').finishedAt).toBe(ingestFinishedAt); // not re-run
    expect(stage(done, 'runtime').state).toBe('completed');
    expect(runtimeRuns).toBe(1);
  });

  it('accepts a zip upload and stores it in S3', async () => {
    // Smallest valid zip: an empty archive (end-of-central-directory record only).
    const emptyZip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x05, 0x06]), Buffer.alloc(18)]);
    const res = await request(app)
      .post('/evaluations')
      .field('submitterName', 'Zip Student')
      .attach('file', emptyZip, 'project.zip');
    expect(res.status).toBe(202);
    submissionIds.push(res.body.submissionId);

    const view = await waitForStatus(res.body.id, ['completed', 'failed']);
    expect(view.status).toBe('completed');
    expect(view.submission.source).toBe('zip');

    const submission = await prisma.submission.findUniqueOrThrow({
      where: { id: res.body.submissionId },
    });
    expect(submission.zipKey).toMatch(
      new RegExp(`^${env.DEFAULT_ORG_ID}/uploads/.+/source\\.zip$`),
    );
    expect(await storage.exists(submission.zipKey!)).toBe(true);
  });
});

describe('validation', () => {
  it.each([
    [{ repoUrl: 'http://github.com/acme/shop', submitterName: 'x' }, 'repoUrl'],
    [{ repoUrl: 'https://evil.example.com/a/b', submitterName: 'x' }, 'repoUrl'],
    [{ repoUrl: 'https://tok@github.com/a/b', submitterName: 'x' }, 'repoUrl'],
    [{ repoUrl: 'https://github.com/a/b', submitterName: '' }, 'submitterName'],
    [{ repoUrl: 'https://github.com/a/b', submitterName: 'x', branch: '-x' }, 'branch'],
    [{ repoUrl: 'https://github.com/a/b', submitterName: 'x', extra: 1 }, ''],
  ])('rejects %j', async (body, path) => {
    const res = await request(app).post('/evaluations').send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('validation_failed');
    expect(res.body.issues.map((i: { path: string }) => i.path)).toContain(path);
  });

  it('rejects malformed JSON', async () => {
    const res = await request(app)
      .post('/evaluations')
      .set('content-type', 'application/json')
      .send('{"repoUrl":');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_json');
  });

  it('rejects an unknown cohort', async () => {
    const res = await request(app)
      .post('/evaluations')
      .send({ repoUrl: 'https://github.com/a/b', submitterName: 'x', cohortId: 'nope' });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('unknown_cohort');
  });

  it('rejects a file that is not a zip', async () => {
    const res = await request(app)
      .post('/evaluations')
      .field('submitterName', 'x')
      .attach('file', Buffer.from('definitely not a zip'), 'project.zip');
    expect(res.status).toBe(400);
    expect(res.body.error).toBe('invalid_zip');
  });

  it('rejects a bad id and returns 404 for an unknown one', async () => {
    expect((await request(app).get('/evaluations/not-an-id!')).status).toBe(400);
    const missing = await request(app).get('/evaluations/cmissingmissingmissing00');
    expect(missing.status).toBe(404);
  });

  it('only retries failed evaluations', async () => {
    const id = await submitUrl();
    await waitForStatus(id, ['completed']);
    const res = await request(app).post(`/evaluations/${id}/retry`);
    expect(res.status).toBe(409);
  });

  it('saves the feature map (features and the endpoints they own) and replaces it on re-run', async () => {
    const feature = (name: string, paths: string[]) => ({
      name,
      description: `${name} feature`,
      pageRef: { path: '/x', component: 'X', file: 'client/src/X.jsx', line: 3 },
      models: ['Product'],
      status: 'worked' as const,
      endpoints: paths.map((path) => ({
        method: 'GET',
        path,
        handlerRef: { file: 'server/routes/x.js', line: 10 },
        status: 'passed' as const,
        statusDetail: null,
        latencyMs: 12,
      })),
    });
    let calls = 0;
    handlers.understanding = async (ctx) => {
      calls++;
      // Saving twice must leave only the second map (stage re-runs are idempotent).
      await ctx.saveFeatureMap([feature('Old', ['/api/old'])]);
      await ctx.saveFeatureMap([
        feature('Products', ['/api/products', '/api/products/:id']),
        feature('Cart', []),
      ]);
      return { status: 'completed' };
    };
    const id = await submitUrl();
    await waitForStatus(id, ['completed']);
    expect(calls).toBe(1);

    const features = await prisma.feature.findMany({
      where: { evaluationId: id },
      include: { endpoints: true },
      orderBy: { name: 'asc' },
    });
    expect(features.map((f) => [f.name, f.endpoints.length])).toEqual([
      ['Cart', 0],
      ['Products', 2],
    ]);
    expect(features[1]).toMatchObject({ status: 'worked', models: ['Product'] });
    expect(features[1]!.endpoints[0]).toMatchObject({
      evaluationId: id,
      status: 'passed',
      latencyMs: 12,
    });
    expect(await prisma.endpoint.count({ where: { evaluationId: id } })).toBe(2);
  });
});
