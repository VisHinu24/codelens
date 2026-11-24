/**
 * Scoring end to end against real Postgres, Redis and S3: the scoring stage reads stored stage
 * outputs and findings, the evaluator reads the breakdown, changes weights, overrides a
 * category (audited), and a graded viva joins the score. Same inputs twice → same score.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import { rescore } from '@codelens/scoring';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  createVivaGradingQueue,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema, type ProjectManifest } from '@codelens/shared';
import { createPipelineWorker, type StageHandlers } from '@codelens/worker/pipeline';
import { createScoringStage } from '@codelens/worker/scoring';
import { stubHandlers } from '@codelens/worker/stages';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { signedIn } from './session';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const vivaQueue = createVivaGradingQueue({ redisUrl: env.REDIS_URL, prefix });

const manifest: ProjectManifest = {
  schemaVersion: 1,
  source: { type: 'url', repoUrl: 'https://github.com/acme/shop' },
  supported: true,
  rootDir: '.',
  unsupportedReasons: [],
  layout: 'split_folders',
  packageManager: { name: 'npm', lockfile: 'package-lock.json', source: 'lockfile' },
  node: { version: '20', source: 'default' },
  packages: [
    {
      dir: 'server',
      role: 'backend',
      scripts: { start: 'node server.js' },
      dependencies: [],
      devDependencies: [],
    },
  ],
  backend: { dir: 'server', entryFile: 'server/server.js', language: 'js', mongo: 'mongoose' },
  stats: { fileCount: 10, totalBytes: 9000, ignoredDirs: [] },
  notes: [],
  envVars: [],
  routes: [
    {
      id: 'r1',
      method: 'GET',
      path: '/api/items',
      middleware: [],
      handler: { file: 'server/controllers/items.js', line: 3 },
      declaredAt: { file: 'server/routes/items.js', line: 2 },
      mounted: true,
    },
  ],
  apiCalls: [],
  components: [],
  models: [
    { id: 'm1', name: 'Item', fields: [], location: { file: 'server/models/Item.js', line: 1 } },
  ],
  pages: [],
};

/** Stub stages that store what the real ones would, then the real scoring stage. */
const handlers: StageHandlers = {
  ...stubHandlers,
  ingest: async (ctx) => ({
    status: 'completed',
    artefacts: { manifest: await ctx.storage.putJson(ctx.keys.manifest, manifest) },
  }),
  static_analysis: async (ctx) => {
    await ctx.storage.putJson(ctx.keys.staticFile('report.json'), {
      metrics: { largeFiles: 0 },
      readme: {
        file: 'README.md',
        hasInstallSteps: true,
        hasRunSteps: false,
        mentionsEnv: false,
        hasEnvExample: false,
        envDocumented: 0,
        envTotal: 0,
      },
    });
    await ctx.saveFindings('M2', [
      {
        id: 'f1',
        module: 'M2',
        category: 'security',
        severity: 'critical',
        title: 'Committed .env file',
        detail: 'server/.env is in the repository.',
        evidence: ['ev_file_0a1b2c3d4e5f60'],
        source: 'deterministic',
        ruleId: 'committed-env-file',
      },
      {
        id: 'f2',
        module: 'M2',
        category: 'code_quality',
        severity: 'low',
        title: 'Long function',
        detail: 'x',
        evidence: ['ev_file_0a1b2c3d4e5f61'],
        source: 'deterministic',
        ruleId: 'long-function',
      },
    ]);
    return { status: 'completed' };
  },
  setup: async (ctx) => {
    await ctx.storage.putJson(ctx.keys.setupFile('result.json'), {
      ok: true,
      targets: [{ dir: 'server', ok: true, rung: 'lockfile', lockfile: 'package-lock.json' }],
      fixes: [],
    });
    return { status: 'completed' };
  },
  runtime: async (ctx) => {
    await ctx.storage.putJson(ctx.keys.runtimeFile('run.json'), {
      status: 'running',
      label: 'Running',
      causes: [],
      boot: { tier: 1, label: 'Started' },
      backend: { health: { ok: true } },
      frontend: null,
    });
    return { status: 'completed' };
  },
  api_test: async (ctx) => {
    await ctx.storage.putJson(ctx.keys.apiFile('result.json'), {
      executed: true,
      summary: { routes: 1, pass: 1, fail: 0, notExecuted: 0 },
    });
    return { status: 'completed' };
  },
  understanding: async (ctx) => {
    await ctx.storage.putJson(ctx.keys.aiFile('understanding.json'), {
      architecture: {
        layers: [
          { layer: 'route', label: 'Routes', side: 'backend', files: ['server/routes/items.js'] },
          { layer: 'model', label: 'Models', side: 'backend', files: ['server/models/Item.js'] },
          { layer: 'config', label: 'Config', side: 'backend', files: ['server/config/db.js'] },
        ],
      },
    });
    return { status: 'completed' };
  },
  scoring: createScoringStage({ prisma, workRoot: tmpdir() }),
};
const worker = createPipelineWorker({
  deps: { prisma, storage, queue, logger, handlers },
  redisUrl: env.REDIS_URL,
  prefix,
  concurrency: 4,
});
const app = createApp({ prisma, queue, vivaQueue, storage, logger, orgId: env.DEFAULT_ORG_ID });
const api = await signedIn(app);

const submissionIds: string[] = [];
const rubricIds: string[] = [];
afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await vivaQueue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  await prisma.rubric.deleteMany({ where: { id: { in: rubricIds } } });
  storage.destroy();
  await prisma.$disconnect();
});

async function evaluated() {
  const res = await api
    .post('/evaluations')
    .send({ repoUrl: 'https://github.com/acme/shop', submitterName: 'Score Student' });
  submissionIds.push(res.body.submissionId);
  const id = res.body.id as string;
  for (let i = 0; i < 200; i++) {
    const r = await api.get(`/evaluations/${id}`);
    if (r.body.status === 'completed') return id;
    if (r.body.status === 'failed') throw new Error(JSON.stringify(r.body));
    await new Promise((x) => setTimeout(x, 150));
  }
  throw new Error('evaluation did not complete');
}

type Cat = {
  category: string;
  raw: number;
  effectiveRaw: number;
  weight: number;
  included: boolean;
};
const cat = (body: { categories: Cat[] }, c: string) =>
  body.categories.find((x) => x.category === c)!;

describe('scoring', () => {
  it('scores a run with formula and evidence, and the same inputs score the same', async () => {
    const [a, b] = await Promise.all([evaluated(), evaluated()]);
    const res = await api.get(`/evaluations/${a}/score`);
    expect(res.status).toBe(200);
    expect(res.body.scored).toBe(true);
    expect(res.body.categories).toHaveLength(6);
    const u = cat(res.body, 'understanding');
    expect(u).toMatchObject({ included: false, weight: 0 });
    expect(res.body.excluded).toEqual([{ category: 'understanding', reason: 'No viva was run.' }]);
    // Committed .env: critical security deduction (−40) and a red flag.
    expect(cat(res.body, 'security').raw).toBe(60);
    expect(res.body.redFlags).toEqual([
      expect.objectContaining({ kind: 'committed_secret', title: 'Committed .env file' }),
    ]);
    const sec = res.body.categories.find((c: Cat) => c.category === 'security');
    expect(sec.details.evidence[0]).toMatchObject({ kind: 'finding', severity: 'critical' });
    expect(cat(res.body, 'runnability').raw).toBe(100);
    expect(res.body.codeQuality).toEqual({ scored: false, findings: { low: 1 } });
    expect(res.body.deterministicShare).toBe(1);
    expect(res.body.total).toBeGreaterThan(70);

    const ev = await api.get(`/evaluations/${a}`);
    expect(ev.body.score).toEqual({ total: res.body.total, band: res.body.band, redFlags: 1 });

    const other = await api.get(`/evaluations/${b}/score`);
    expect(other.body.total).toBe(res.body.total);
    expect(other.body.categories.map((c: Cat) => c.raw)).toEqual(
      res.body.categories.map((c: Cat) => c.raw),
    );
  });

  it('re-scores with new weights and overrides, without re-running, and audits each change', async () => {
    const id = await evaluated();
    const start = (await api.get(`/evaluations/${id}/score`)).body;

    const weights = {
      runnability: 25,
      functionality: 30,
      architecture: 15,
      security: 40,
      engineering: 10,
      understanding: 10,
    };
    const bad = await api
      .put(`/evaluations/${id}/score/rubric`)
      .send({ weights: { ...weights, understanding: 200 } });
    expect(bad.status).toBe(400);
    const tooMuchAi = await api.put(`/evaluations/${id}/score/rubric`).send({
      weights: {
        ...weights,
        runnability: 0,
        functionality: 0,
        architecture: 0,
        security: 30,
        engineering: 10,
        understanding: 50,
      },
    });
    expect(tooMuchAi.status).toBe(400);
    expect(tooMuchAi.body.message).toMatch(/at most 40%/);

    const heavier = await api.put(`/evaluations/${id}/score/rubric`).send({ weights });
    expect(heavier.status).toBe(200);
    rubricIds.push(heavier.body.rubric.id);
    expect(heavier.body.rubric).toMatchObject({ name: 'Custom', custom: true });
    expect(heavier.body.total).toBeLessThan(start.total); // security (60) weighs more now
    expect(cat(heavier.body, 'security').raw).toBe(60); // raw scores unchanged
    // Same weights again: same rubric row.
    const again = await api.put(`/evaluations/${id}/score/rubric`).send({ weights });
    expect(again.body.rubric.id).toBe(heavier.body.rubric.id);

    const noNote = await api
      .put(`/evaluations/${id}/score/categories/functionality`)
      .send({ raw: 20, note: '' });
    expect(noNote.status).toBe(400);
    const over = await api
      .put(`/evaluations/${id}/score/categories/functionality`)
      .send({ raw: 20, note: 'Only the demo route works in class' });
    expect(over.status).toBe(200);
    const f = over.body.categories.find((c: Cat) => c.category === 'functionality');
    expect(f.raw).toBe(100);
    expect(f.effectiveRaw).toBe(20);
    expect(f.override).toMatchObject({ raw: 20, note: 'Only the demo route works in class' });
    expect(over.body.total).toBeLessThan(heavier.body.total);

    const removed = await api
      .put(`/evaluations/${id}/score/categories/functionality`)
      .send({ raw: null, note: 'Checked again, it works' });
    expect(removed.body.total).toBe(heavier.body.total);

    const reset = await api.delete(`/evaluations/${id}/score/rubric`);
    expect(reset.body.total).toBe(start.total);
    expect(reset.body.rubric).toMatchObject({ name: 'CodeLens default', custom: false });
    expect(reset.body.audit.map((x: { action: string }) => x.action)).toEqual([
      'score.rubric_reset',
      'score.override_removed',
      'score.override',
      'score.rubric_changed',
    ]);
    expect(reset.body.audit[2]).toMatchObject({
      target: 'functionality',
      note: 'Only the demo route works in class',
      before: { raw: 100, override: null, note: null },
      after: { raw: 100, override: 20 },
    });
    // Exit gate 3: every score and rubric change names who made it.
    const admin = await prisma.user.findUniqueOrThrow({ where: { email: 'admin@codelens.local' } });
    const entries = await prisma.auditLog.findMany({
      where: { evaluationId: id, action: { startsWith: 'score.' } },
    });
    expect(entries.length).toBeGreaterThanOrEqual(4);
    expect(entries.every((e) => e.actorId === admin.id)).toBe(true);
    const overridden = await prisma.score.findFirst({ where: { evaluationId: id } });
    expect(overridden?.overriddenById ?? admin.id).toBe(admin.id);
  });

  it('adds the viva once graded, with the weights rescaled back', async () => {
    const id = await evaluated();
    const start = (await api.get(`/evaluations/${id}/score`)).body;
    await prisma.vivaQuestion.createMany({
      data: [0.9, 0.3].map((grade, i) => ({
        evaluationId: id,
        position: i + 1,
        kind: 'what',
        difficulty: 'easy',
        question: `Q${i}`,
        expectedAnswer: 'A',
        codeRef: { file: 'server/x.js', line: 1, endLine: 2 },
        context: '',
        code: '',
        grade,
        aiGrade: grade,
      })),
    });
    await prisma.vivaSession.create({
      data: {
        evaluationId: id,
        tokenHash: randomUUID(),
        status: 'graded',
        timeLimitSec: 600,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await rescore(prisma, id);
    const res = (await api.get(`/evaluations/${id}/score`)).body;
    const u = cat(res, 'understanding');
    expect(u).toMatchObject({ included: true, raw: 60, weight: 10 });
    expect(res.excluded).toEqual([]);
    expect(res.deterministicShare).toBe(0.9);
    // 90% of the old total plus 10% of 60.
    expect(res.total).toBeCloseTo(start.total * 0.9 + 6, 0);
  });
});
