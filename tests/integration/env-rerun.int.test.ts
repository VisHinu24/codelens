/**
 * A re-run with new .env values reuses ingest, static analysis and install, so everything those
 * stages stored must reach the new evaluation, and the same inputs must score the same.
 * Real Postgres, Redis and S3; the scoring stage is the real one.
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
import {
  artefactKeys,
  parseEnv,
  ServerEnvSchema,
  StageStatusMapSchema,
  type ProjectManifest,
} from '@codelens/shared';
import { createPipelineWorker, type StageHandlers } from '@codelens/worker/pipeline';
import { createScoringStage } from '@codelens/worker/scoring';
import { stubHandlers } from '@codelens/worker/stages';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 1 });
const secrets = secretBox(randomBytes(32).toString('base64'));

const manifest: ProjectManifest = {
  schemaVersion: 1,
  source: { type: 'url', repoUrl: 'https://github.com/acme/rerun' },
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

const STATIC_FILES = [
  'findings.json',
  'evidence.json',
  'import-graph.json',
  'clones.json',
  'audit.json',
  'eslint.json',
];

/** What the understanding stage could read of the reused static outputs, per evaluation. */
const seen = new Map<string, { importGraph: unknown; functions: unknown; evidence: unknown }>();

const handlers: StageHandlers = {
  ...stubHandlers,
  ingest: async (ctx) => ({
    status: 'completed',
    artefacts: { manifest: await ctx.storage.putJson(ctx.keys.manifest, manifest) },
  }),
  // Stores the same objects, and reports them the same way, as the real stage.
  static_analysis: async (ctx) => {
    const artefacts: Record<string, string> = {
      manifest: await ctx.storage.putJson(ctx.keys.manifest, manifest),
      report: await ctx.storage.putJson(ctx.keys.staticFile('report.json'), {
        metrics: { largeFiles: 2 },
        readme: {
          file: 'README.md',
          hasInstallSteps: true,
          hasRunSteps: true,
          mentionsEnv: true,
          hasEnvExample: false,
          envDocumented: 0,
          envTotal: 0,
        },
      }),
      functions: await ctx.storage.putJson(ctx.keys.astIndex('functions.json'), [{ name: 'f' }]),
    };
    for (const name of STATIC_FILES)
      artefacts[name] = await ctx.storage.putJson(ctx.keys.staticFile(name), { name });
    return { status: 'completed', artefacts };
  },
  setup: async (ctx) => ({
    status: 'completed',
    artefacts: {
      result: await ctx.storage.putJson(ctx.keys.setupFile('result.json'), {
        ok: true,
        targets: [{ dir: 'server', ok: true, rung: 'lockfile', lockfile: 'package-lock.json' }],
        fixes: [],
      }),
      evidence: await ctx.storage.putJson(ctx.keys.setupFile('evidence.json'), []),
      log: await ctx.storage.putText(ctx.keys.log('install-00.log'), 'installed\n'),
    },
  }),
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
    const read = async (key: string) =>
      (await ctx.storage.exists(key)) ? ctx.storage.getJson(key) : null;
    seen.set(ctx.evaluationId, {
      importGraph: await read(ctx.keys.staticFile('import-graph.json')),
      functions: await read(ctx.keys.astIndex('functions.json')),
      evidence: await read(ctx.keys.staticFile('evidence.json')),
    });
    await ctx.storage.putJson(ctx.keys.aiFile('understanding.json'), {
      architecture: {
        layers: [
          { layer: 'route', label: 'Routes', side: 'backend', files: ['server/routes/items.js'] },
          { layer: 'model', label: 'Models', side: 'backend', files: ['server/models/Item.js'] },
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
  concurrency: 2,
});
const app = createApp({ prisma, queue, storage, logger, secrets, orgId: env.DEFAULT_ORG_ID });

const submissionIds: string[] = [];
const rubricIds: string[] = [];
afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  await prisma.rubric.deleteMany({ where: { id: { in: rubricIds } } });
  storage.destroy();
  await prisma.$disconnect();
});

async function finished(id: string) {
  for (let i = 0; i < 200; i++) {
    const r = await request(app).get(`/evaluations/${id}`);
    if (r.body.status === 'completed') return;
    if (r.body.status === 'failed') throw new Error(JSON.stringify(r.body));
    await new Promise((x) => setTimeout(x, 150));
  }
  throw new Error(`Evaluation ${id} did not finish`);
}

type Score = {
  total: number;
  rubric: { id: string; custom: boolean; weights: Record<string, number> };
  categories: Array<{ category: string; raw: number }>;
};
const rawOf = (s: Score, category: string) =>
  s.categories.find((c) => c.category === category)!.raw;

describe('re-run with new .env values', () => {
  it('keeps static outputs, custom weights and the same score', async () => {
    const created = await request(app)
      .post('/evaluations')
      .send({ repoUrl: 'https://github.com/acme/rerun', submitterName: 'Rerun Student' });
    submissionIds.push(created.body.submissionId);
    const id = created.body.id as string;
    await finished(id);

    const weights = {
      runnability: 21,
      functionality: 33,
      architecture: 17,
      security: 11,
      engineering: 13,
      understanding: 5,
    };
    const weighted = await request(app).put(`/evaluations/${id}/score/rubric`).send({ weights });
    expect(weighted.status).toBe(200);
    const before = weighted.body as Score;
    rubricIds.push(before.rubric.id);

    const res = await request(app)
      .put(`/evaluations/${id}/env`)
      .send({ env: { JWT_SECRET: 'now-real' } });
    expect(res.status).toBe(202);
    const rerunId = res.body.id as string;
    await finished(rerunId);

    // Later stages read the reused outputs under the re-run's own keys.
    const keys = artefactKeys(env.DEFAULT_ORG_ID, rerunId);
    for (const name of ['report.json', ...STATIC_FILES])
      expect(await storage.exists(keys.staticFile(name)), name).toBe(true);
    expect(await storage.getText(keys.log('install-00.log'))).toBe('installed\n');
    expect(seen.get(rerunId)).toEqual(seen.get(id));
    expect(seen.get(rerunId)?.importGraph).toEqual({ name: 'import-graph.json' });

    // The reused stages' records point at the re-run's copies.
    const row = await prisma.evaluation.findUniqueOrThrow({ where: { id: rerunId } });
    const statuses = StageStatusMapSchema.parse(row.stageStatuses);
    for (const stage of ['ingest', 'static_analysis', 'setup'] as const) {
      const status = statuses[stage];
      expect(status?.status).toBe('completed');
      if (status?.status !== 'completed') continue;
      expect(Object.keys(status.artefacts).length).toBeGreaterThan(0);
      for (const key of Object.values(status.artefacts))
        expect(key.startsWith(`${keys.root}/`), key).toBe(true);
    }

    const after = (await request(app).get(`/evaluations/${rerunId}/score`)).body as Score;
    expect(after.rubric).toMatchObject({ id: before.rubric.id, custom: true, weights });
    expect(rawOf(after, 'engineering')).toBe(rawOf(before, 'engineering'));
    expect(rawOf(after, 'architecture')).toBe(rawOf(before, 'architecture'));
    expect(after.total).toBe(before.total);
  });
});
