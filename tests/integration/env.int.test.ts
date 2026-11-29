/**
 * Phase 6: evaluator-supplied .env values. Encrypted at rest, only key names shown, and
 * supplying values later re-runs only runtime and API testing (stages 1–3 reused).
 * Real Postgres, Redis and S3; stub stages.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  secretBox,
  storageConfigFromEnv,
} from '@codelens/server';
import { artefactKeys, parseEnv, ServerEnvSchema, type EvaluationView } from '@codelens/shared';
import { createPipelineWorker, type StageHandlers } from '@codelens/worker/pipeline';
import { stubHandlers } from '@codelens/worker/stages';
import { randomBytes, randomUUID } from 'node:crypto';
import { signedIn } from './session';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const secrets = secretBox(randomBytes(32).toString('base64'));

/** What the runtime stage saw, per evaluation: the decrypted values. */
const seenByRuntime = new Map<string, Record<string, string> | null>();
const handlers: StageHandlers = {
  ...stubHandlers,
  runtime: async (ctx) => {
    seenByRuntime.set(
      ctx.evaluationId,
      ctx.submission.envSealed ? await secrets.open(ctx.submission.envSealed) : null,
    );
    return stubHandlers.runtime(ctx);
  },
};
const worker = createPipelineWorker({
  deps: { prisma, storage, queue, logger, handlers },
  redisUrl: env.REDIS_URL,
  prefix,
  concurrency: 4,
});
const app = createApp({ prisma, queue, storage, logger, secrets, orgId: env.DEFAULT_ORG_ID });
const api = await signedIn(app);
const appWithoutKey = createApp({ prisma, queue, storage, logger, orgId: env.DEFAULT_ORG_ID });
const apiWithoutKey = await signedIn(appWithoutKey);

const submissionIds: string[] = [];
afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  storage.destroy();
  await prisma.$disconnect();
});

async function submit(body: Record<string, unknown> = {}) {
  const res = await api
    .post('/evaluations')
    .send({ repoUrl: 'https://github.com/acme/shop', submitterName: 'Env Test', ...body });
  expect(res.status).toBe(202);
  submissionIds.push(res.body.submissionId);
  return res.body as { id: string; submissionId: string };
}

async function waitFor(id: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api.get(`/evaluations/${id}`);
    if (['completed', 'failed'].includes(res.body.status)) return res.body as EvaluationView;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Evaluation ${id} did not finish`);
}

const SECRET = 'sk_live_this-is-a-real-looking-value';

describe('evaluator .env values', () => {
  it('are encrypted at rest; only key names are shown; the runtime stage gets the values', async () => {
    const { id, submissionId } = await submit({
      env: { STRIPE_SECRET_KEY: SECRET, MONGO_URI: 'mongodb://real-host/db' },
    });
    const view = await waitFor(id);
    expect(view.status).toBe('completed');
    expect(view.submission.envKeys).toEqual(['MONGO_URI', 'STRIPE_SECRET_KEY']);
    expect(JSON.stringify(view)).not.toContain(SECRET);

    const row = await prisma.submission.findUniqueOrThrow({ where: { id: submissionId } });
    expect(row.envSealed).toMatch(/^v2:/);
    expect(row.envSealed).not.toContain('real-looking');
    expect(seenByRuntime.get(id)).toEqual({
      STRIPE_SECRET_KEY: SECRET,
      MONGO_URI: 'mongodb://real-host/db',
    });
  });

  it('rejects bad keys, and refuses values when the server has no encryption key', async () => {
    const bad = await api
      .post('/evaluations')
      .send({ repoUrl: 'https://github.com/acme/shop', submitterName: 'x', env: { lower: 'x' } });
    expect(bad.status).toBe(400);

    const noKey = await apiWithoutKey
      .post('/evaluations')
      .send({ repoUrl: 'https://github.com/acme/shop', submitterName: 'x', env: { A_KEY: 'x' } });
    expect(noKey.status).toBe(503);
    expect(noKey.body.error).toBe('env_unavailable');
  });

  it('supplying values later re-runs only runtime and API testing', async () => {
    const { id } = await submit();
    const first = await waitFor(id);
    expect(first.status).toBe('completed');
    expect(seenByRuntime.get(id)).toBeNull();
    // Something to carry over: a static-analysis finding and the manifest.
    await prisma.finding.create({
      data: {
        evaluationId: id,
        module: 'M2',
        category: 'security',
        severity: 'low',
        title: 'carried over',
        detail: '',
        evidence: ['ev_x'],
        source: 'deterministic',
      },
    });
    await storage.putJson(artefactKeys(env.DEFAULT_ORG_ID, id).manifest, { marker: true });

    const res = await api.put(`/evaluations/${id}/env`).send({ env: { JWT_SECRET: 'now-real' } });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ rerunOf: id, resumeFrom: 'runtime', envKeys: ['JWT_SECRET'] });

    const rerun = await waitFor(res.body.id);
    expect(rerun.status).toBe('completed');
    expect(rerun.rerunOf).toBe(id);
    const stageOf = (v: EvaluationView, n: string) => v.stages.find((s) => s.name === n)!;
    // Stages 1–3 are the original results (same timings), not new runs.
    for (const s of ['ingest', 'static_analysis', 'setup']) {
      expect(stageOf(rerun, s).startedAt).toBe(stageOf(first, s).startedAt);
    }
    for (const s of ['runtime', 'api_test']) {
      expect(stageOf(rerun, s).state).toBe('completed');
      expect(stageOf(rerun, s).startedAt! > stageOf(first, s).startedAt!).toBe(true);
    }
    expect(seenByRuntime.get(res.body.id)).toEqual({ JWT_SECRET: 'now-real' });
    const carried = await prisma.finding.findMany({ where: { evaluationId: res.body.id } });
    expect(carried.map((f) => f.title)).toEqual(['carried over']);
    expect(await storage.getJson(artefactKeys(env.DEFAULT_ORG_ID, res.body.id).manifest)).toEqual({
      marker: true,
    });
  });

  it('refuses a re-run while the evaluation is still running', async () => {
    const { id } = await submit();
    const res = await api.put(`/evaluations/${id}/env`).send({ env: { JWT_SECRET: 'x' } });
    expect([409]).toContain(res.status);
    await waitFor(id);
  });
});
