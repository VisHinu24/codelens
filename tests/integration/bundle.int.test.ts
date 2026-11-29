/**
 * Moving an evaluation between installs (used to bring GitHub Actions runs into a local
 * install): export, delete, import, and the report reads the same. Importing twice adds nothing,
 * and a bundle that points outside its evaluations is refused.
 *
 *   npm run infra:up && npm run test:integration
 */
import { prisma } from '@codelens/db';
import { buildReport, exportBundle, importBundle } from '@codelens/report';
import { createStorage, storageConfigFromEnv } from '@codelens/server';
import { artefactKeys, parseEnv, ServerEnvSchema } from '@codelens/shared';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SEEDED_ADMIN } from './session';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const storage = createStorage(storageConfigFromEnv(env));
const deps = { prisma, storage, orgId };
const now = new Date().toISOString();
const done = { status: 'completed', startedAt: now, finishedAt: now, durationMs: 1, artefacts: {} };

let dir = '';
let evaluationId = '';
let submissionId = '';
let keys: ReturnType<typeof artefactKeys>;

async function seed() {
  const submission = await prisma.submission.create({
    data: {
      orgId,
      createdById: (await prisma.user.findUniqueOrThrow({ where: { email: SEEDED_ADMIN } })).id,
      submitterName: 'Bundle Student',
      source: 'url',
      repoUrl: 'https://github.com/acme/bundle',
    },
  });
  submissionId = submission.id;
  const evaluation = await prisma.evaluation.create({
    data: {
      submissionId,
      status: 'completed',
      stage: 'scoring',
      runResult: 'running',
      scoreTotal: 64.2,
      scoreBand: 'average',
      scoredAt: new Date(),
      scoreSummary: { deterministicShare: 0.8, excluded: [], redFlags: [] },
      stageStatuses: Object.fromEntries(
        ['ingest', 'static_analysis', 'setup', 'runtime', 'api_test', 'scoring'].map((s) => [
          s,
          done,
        ]),
      ),
    },
  });
  evaluationId = evaluation.id;
  keys = artefactKeys(orgId, evaluationId);
  await storage.putJson(keys.runtimeFile('run.json'), {
    status: 'running',
    label: 'Running',
    causes: [],
    boot: { tier: 1, label: 'Verified' },
    backend: { health: { ok: true } },
    frontend: null,
  });
  await storage.putText(keys.log('boot.log'), 'listening on 5000\n');
  const feature = await prisma.feature.create({
    data: { evaluationId, name: 'Login', models: ['User'], status: 'worked' },
  });
  await prisma.endpoint.create({
    data: {
      evaluationId,
      method: 'POST',
      path: '/api/login',
      handlerRef: { file: 'server/auth.js', line: 3 },
      status: 'passed',
      featureId: feature.id,
    },
  });
  await prisma.finding.create({
    data: {
      evaluationId,
      module: 'security',
      category: 'auth',
      severity: 'high',
      title: 'Password stored in plain text',
      detail: 'User.create saves the password as given',
      evidence: [],
      source: 'deterministic',
    },
  });
  await prisma.score.create({
    data: {
      evaluationId,
      category: 'runnability',
      raw: 90,
      weight: 30,
      weighted: 27,
      rubricVersion: 1,
      details: { formula: 'parts' },
    },
  });
  await prisma.auditLog.create({
    data: {
      orgId,
      evaluationId,
      action: 'score.override',
      target: 'runnability',
      before: undefined,
    },
  });
  const pdfKey = `${keys.root}/report/report.pdf`;
  await storage.upload(pdfKey, Buffer.from('%PDF-1.7 test'), 'application/pdf');
  await prisma.reportExport.create({
    data: { evaluationId, contentHash: 'h1', status: 'completed', storageKey: pdfKey },
  });
}

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codelens-bundle-'));
  await seed();
});

afterAll(async () => {
  await prisma.submission.deleteMany({ where: { id: submissionId } });
  await rm(dir, { recursive: true, force: true });
  storage.destroy();
});

describe('evaluation bundles', () => {
  it('round-trips an evaluation: same report, same files', async () => {
    const before = await buildReport(deps, evaluationId, 'evaluator');
    const bundle = await exportBundle({ ...deps, dir, evaluationIds: [evaluationId] });
    expect(bundle.evaluationIds).toEqual([evaluationId]);
    expect(bundle.objects.map((o) => o.key)).toContain(`${keys.root}/report/report.pdf`);

    await prisma.submission.delete({ where: { id: submissionId } });
    for (const o of bundle.objects) await storage.delete(o.key);
    expect(await buildReport(deps, evaluationId, 'evaluator')).toBeNull();

    const result = await importBundle({ ...deps, dir });
    expect(result.evaluationIds).toEqual([evaluationId]);
    expect(result.files).toBe(bundle.objects.length);
    const after = await buildReport(deps, evaluationId, 'evaluator');
    expect(after).toEqual(before);
    expect((await storage.getBytes(`${keys.root}/report/report.pdf`)).toString()).toBe(
      '%PDF-1.7 test',
    );
    const endpoint = await prisma.endpoint.findFirstOrThrow({ where: { evaluationId } });
    expect(endpoint.featureId).not.toBeNull();
  });

  it('adds nothing when the same bundle is imported again', async () => {
    const again = await importBundle({ ...deps, dir });
    expect(again.rows).toBe(0);
  });

  it('drops links to users of the source install', async () => {
    // A bundle from GitHub Actions: its submitter, override and audit actor are CI users that
    // don't exist here.
    const path = join(dir, 'bundle.json');
    const original = await readFile(path, 'utf8');
    const bundle = JSON.parse(original);
    expect(bundle.tables.Submission[0].createdById).toBeNull();
    bundle.tables.Submission[0].createdById = 'cuser0000000000000000ci';
    bundle.tables.Score[0].overriddenById = 'cuser0000000000000000ci';
    bundle.tables.AuditLog[0].actorId = 'cuser0000000000000000ci';
    await writeFile(path, JSON.stringify(bundle));
    await prisma.submission.deleteMany({ where: { id: submissionId } });
    try {
      await importBundle({ ...deps, dir });
      const s = await prisma.submission.findUniqueOrThrow({ where: { id: submissionId } });
      expect(s.createdById).toBeNull();
      const score = await prisma.score.findFirstOrThrow({ where: { evaluationId } });
      expect(score.overriddenById).toBeNull();
    } finally {
      await writeFile(path, original);
    }
  });

  it('refuses a bundle with a file outside its evaluations', async () => {
    const path = join(dir, 'bundle.json');
    const original = await readFile(path, 'utf8');
    const bundle = JSON.parse(original);
    bundle.objects[0].key = `${orgId}/someone-elses-evaluation-id-000/run.json`;
    await writeFile(path, JSON.stringify(bundle));
    await expect(importBundle({ ...deps, dir })).rejects.toThrow(/outside its evaluations/);
    await writeFile(path, original);
  });

  it('refuses a bundle from another org', async () => {
    await expect(importBundle({ ...deps, orgId: 'org_other', dir })).rejects.toThrow(
      /belongs to org/,
    );
  });
});
