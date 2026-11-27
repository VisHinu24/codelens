/**
 * Real M1 ingest stage end to end: zip uploads (MERN, Next.js, malicious) and GitHub URLs.
 * The URL tests need internet access.
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import {
  parseEnv,
  ProjectManifestSchema,
  ServerEnvSchema,
  type EvaluationView,
  type ReportView,
} from '@codelens/shared';
import { createIngestStage } from '@codelens/worker/ingest';
import { createPipelineWorker, type StageHandlers } from '@codelens/worker/pipeline';
import { stubHandlers } from '@codelens/worker/stages';
import { createStaticAnalysisStage } from '@codelens/worker/static-analysis';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signedIn } from './session';
import { afterAll, describe, expect, it } from 'vitest';
import yazl from 'yazl';

const env = parseEnv(ServerEnvSchema, process.env);
const prefix = `test-${randomUUID().slice(0, 8)}`;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
// Two attempts, to prove submission errors skip the retry.
const queue = createEvaluationQueue({ redisUrl: env.REDIS_URL, prefix, attempts: 2 });
const workRoot = await mkdtemp(join(tmpdir(), 'codelens-int-'));
const staticStage = createStaticAnalysisStage({ workRoot, audit: false });
/** Set to true to delete the work folder before static analysis (simulates another worker). */
let wipeBeforeStatic = false;
const handlers: StageHandlers = {
  ...stubHandlers,
  ingest: createIngestStage({ workRoot }),
  static_analysis: async (ctx) => {
    if (wipeBeforeStatic)
      await rm(join(workRoot, ctx.evaluationId), { recursive: true, force: true });
    return staticStage(ctx);
  },
};
const worker = createPipelineWorker({
  deps: {
    prisma,
    storage,
    queue,
    logger,
    handlers,
    onFinished: (id) => rm(join(workRoot, id), { recursive: true, force: true }),
  },
  redisUrl: env.REDIS_URL,
  prefix,
});
const app = createApp({ prisma, queue, storage, logger, orgId: env.DEFAULT_ORG_ID });
const api = await signedIn(app);
const submissionIds: string[] = [];

afterAll(async () => {
  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  await prisma.submission.deleteMany({ where: { id: { in: submissionIds } } });
  storage.destroy();
  await rm(workRoot, { recursive: true, force: true });
  await prisma.$disconnect();
});

async function makeZip(files: Record<string, string>): Promise<Buffer> {
  const zip = new yazl.ZipFile();
  for (const [name, content] of Object.entries(files)) zip.addBuffer(Buffer.from(content), name);
  zip.end();
  const chunks: Buffer[] = [];
  for await (const c of zip.outputStream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function submitZip(zip: Buffer) {
  const res = await api
    .post('/evaluations')
    .field('submitterName', 'Zip Student')
    .attach('file', zip, 'project.zip');
  expect(res.status).toBe(202);
  submissionIds.push(res.body.submissionId);
  return res.body.id as string;
}

async function submitUrl(repoUrl: string) {
  const res = await api.post('/evaluations').send({ repoUrl, submitterName: 'URL Student' });
  expect(res.status).toBe(202);
  submissionIds.push(res.body.submissionId);
  return res.body.id as string;
}

async function waitDone(id: string, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await api.get(`/evaluations/${id}`);
    if (res.body.status === 'completed' || res.body.status === 'failed')
      return res.body as EvaluationView;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Evaluation ${id} did not finish`);
}

const manifestOf = async (id: string) => {
  const evaluation = await prisma.evaluation.findUniqueOrThrow({ where: { id } });
  expect(evaluation.manifestKey).toBeTruthy();
  return ProjectManifestSchema.parse(await storage.getJson(evaluation.manifestKey!));
};

const NL = String.fromCharCode(10);
const mernFiles = {
  'shop-main/client/package.json': JSON.stringify({
    dependencies: { react: '^18', 'react-scripts': '5' },
  }),
  'shop-main/client/src/App.js': 'export default () => null;',
  'shop-main/server/package.json': JSON.stringify({
    dependencies: { express: '^4', mongoose: '^8' },
    scripts: { start: 'node index.js' },
    engines: { node: '18.x' },
  }),
  'shop-main/server/index.js': [
    "const express = require('express');",
    "const cors = require('cors');",
    'const app = express();',
    'app.use(cors());',
    "app.use('/api/items', require('./routes/items'));",
    'app.listen(5000);',
  ].join(NL),
  'shop-main/server/routes/items.js': [
    "const router = require('express').Router();",
    "const Item = require('../models/Item');",
    "router.get('/', async (req, res) => res.json(await Item.find()));",
    "router.post('/', async (req, res) => res.json(await Item.create(req.body)));",
    "router.delete('/:id', async (req, res) => res.json(await Item.findOne({ name: req.body.name })));",
    'module.exports = router;',
  ].join(NL),
  'shop-main/server/models/Item.js': [
    "const mongoose = require('mongoose');",
    "module.exports = mongoose.model('Item', new mongoose.Schema({ name: { type: String, required: true } }));",
  ].join(NL),
  'shop-main/server/package-lock.json': '{"lockfileVersion": 3}',
  'shop-main/server/node_modules/express/index.js': '// committed by mistake',
};

describe('static analysis stage', () => {
  it('extracts routes and models, saves the report and stores findings', async () => {
    const id = await submitZip(await makeZip(mernFiles));
    const view = await waitDone(id);
    expect(view.status).toBe('completed');
    const stage = view.stages.find((s) => s.name === 'static_analysis')!;
    expect(stage.state).toBe('completed');
    expect(Object.keys(stage.artefacts ?? {})).toEqual(
      expect.arrayContaining([
        'manifest',
        'report',
        'findings',
        'evidence',
        'importGraph',
        'eslint',
      ]),
    );

    const m = await manifestOf(id);
    expect(m.routes.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'DELETE /api/items/:id',
      'GET /api/items',
      'POST /api/items',
    ]);
    expect(m.models.map((x) => x.name)).toEqual(['Item']);

    const report = await storage.getJson<{ counts: { routes: number }; durationMs: number }>(
      stage.artefacts!.report!,
    );
    expect(report.counts.routes).toBe(3);

    const rows = await prisma.finding.findMany({ where: { evaluationId: id, module: 'M2' } });
    const titles = rows.map((r) => r.title);
    expect(titles).toEqual(
      expect.arrayContaining([
        'CORS allows any origin',
        'POST /api/items has no auth middleware',
        'Query built from raw request data',
      ]),
    );
    expect(
      rows.every((r) => r.source === 'deterministic' && (r.evidence as string[]).length > 0),
    ).toBe(true);
  });

  it('fetches the source again when the work folder is gone', async () => {
    wipeBeforeStatic = true;
    try {
      const id = await submitZip(await makeZip(mernFiles));
      const view = await waitDone(id);
      expect(view.stages.find((s) => s.name === 'static_analysis')?.state).toBe('completed');
      expect((await manifestOf(id)).routes).toHaveLength(3);
    } finally {
      wipeBeforeStatic = false;
    }
  });
});

describe('ingest stage', () => {
  it('unzips a MERN project, detects it and saves the manifest', async () => {
    const id = await submitZip(await makeZip(mernFiles));
    const view = await waitDone(id);
    expect(view.status).toBe('completed');
    expect(view.stages.find((s) => s.name === 'ingest')?.artefacts?.manifest).toBe(
      `${env.DEFAULT_ORG_ID}/${id}/manifest.json`,
    );

    const m = await manifestOf(id);
    expect(m).toMatchObject({
      supported: true,
      layout: 'split_folders',
      packageManager: { name: 'npm', lockfile: 'server/package-lock.json' },
      node: { version: '18', source: 'engines' },
      frontend: { dir: 'client', tool: 'cra' },
      backend: { dir: 'server', entryFile: 'server/index.js', mongo: 'mongoose' },
      stats: { fileCount: 7, ignoredDirs: ['node_modules'] },
    });
    expect(existsSync(join(workRoot, id))).toBe(false); // work folder cleaned up
  });

  it('stops early with a reason for an unsupported stack', async () => {
    const id = await submitZip(
      await makeZip({
        'package.json': JSON.stringify({ dependencies: { next: '14', react: '18' } }),
      }),
    );
    const view = await waitDone(id);
    expect(view.status).toBe('completed');
    expect(view.stages[0]!.state).toBe('completed');
    for (const s of view.stages.slice(1)) {
      expect(s.state).toBe('skipped');
      expect(s.reason).toMatch(/not supported in V1: Next\.js/);
    }
    expect((await manifestOf(id)).supported).toBe(false);
    // The report's verdict says so and why, instead of a bare "Finished".
    const report = (await api.get(`/evaluations/${id}/report`)).body as ReportView;
    expect(report.verdict.headline).toBe('Not supported');
    expect(report.verdict.summary).toMatch(/evaluates MERN projects\. .*Next\.js/);
  });

  it('fails a malicious zip without retrying', async () => {
    const buf = await makeZip({ 'aa/bbbbbbbbb.txt': 'pwned' });
    const evil = Buffer.from(
      buf.toString('latin1').replaceAll('aa/bbbbbbbbb.txt', 'aa/../../x.txtxx'),
      'latin1',
    );
    const view = await waitDone(await submitZip(evil));
    expect(view.status).toBe('failed');
    expect(view.stages[0]).toMatchObject({ state: 'failed', attempt: 1 });
    expect(view.stages[0]!.error).toMatch(/unsafe path/);
  });

  it('clones a public GitHub repo and records git signals', async () => {
    const id = await submitUrl('https://github.com/octocat/Hello-World');
    const view = await waitDone(id);
    expect(view.status).toBe('completed');
    const m = await manifestOf(id);
    expect(m.supported).toBe(false);
    expect(m.unsupportedReasons[0]).toMatch(/No package\.json/);
    expect(m.source).toMatchObject({
      type: 'url',
      commitSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    expect(m.git?.commitCount).toBeGreaterThanOrEqual(1);
    // No commit was pinned: the one that was cloned is recorded, so the report shows it.
    const after = (await api.get(`/evaluations/${id}`)).body as EvaluationView;
    expect(after.submission.commitSha).toBe(m.source.commitSha);
  });

  it('fails clearly for a repo that does not exist, without retrying', async () => {
    const view = await waitDone(
      await submitUrl('https://github.com/VisHinu24/no-such-repo-codelens-test'),
    );
    expect(view.status).toBe('failed');
    expect(view.stages[0]).toMatchObject({ state: 'failed', attempt: 1 });
    expect(view.stages[0]!.error).toMatch(/not found or not public/);
  });
});
