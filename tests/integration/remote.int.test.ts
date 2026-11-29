/**
 * The dev-only remote evaluation routes, with GitHub faked: starting a run sends the URL and a
 * request id to the workflow, and a finished run's bundle is imported once into this install.
 *
 *   npm run infra:up && npm run test:integration
 */
import { createApp } from '@codelens/api/app';
import { prisma } from '@codelens/db';
import { exportBundle } from '@codelens/report';
import {
  createEvaluationQueue,
  createLogger,
  createStorage,
  storageConfigFromEnv,
} from '@codelens/server';
import { parseEnv, ServerEnvSchema } from '@codelens/shared';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { signedIn } from './session';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import yazl from 'yazl';

const env = parseEnv(ServerEnvSchema, process.env);
const orgId = env.DEFAULT_ORG_ID;
const logger = createLogger('test', { level: 'silent' });
const storage = createStorage(storageConfigFromEnv(env));
const queue = createEvaluationQueue({
  redisUrl: env.REDIS_URL,
  prefix: `test-${randomUUID().slice(0, 8)}`,
  attempts: 1,
});
const remote = {
  token: 'test-token',
  repo: 'acme/codelens',
  workflow: 'bench-e2e.yml',
  ref: 'main',
};
const requestId = randomUUID().replace(/-/g, '').slice(0, 12);

let dir = '';
let evaluationId = '';
let zip: Buffer;
let zipFailures = 1;
const calls: Array<{ url: string; method: string; body: unknown; auth: string | null }> = [];

/** Zips the exported bundle the way the workflow's artifact holds it: under bundle/. */
async function zipBundle(bundleDir: string) {
  const z = new yazl.ZipFile();
  z.addFile(join(bundleDir, 'bundle.json'), 'bundle/bundle.json');
  for (const f of await readdir(join(bundleDir, 'objects'))) {
    z.addFile(join(bundleDir, 'objects', f), `bundle/objects/${f}`);
  }
  z.end();
  const chunks: Buffer[] = [];
  for await (const c of z.outputStream) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

const fakeGitHub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const headers = new Headers(init?.headers);
  calls.push({
    url,
    method: init?.method ?? 'GET',
    body: init?.body ? JSON.parse(String(init.body)) : null,
    auth: headers.get('authorization'),
  });
  const json = (v: unknown, status = 200) =>
    new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });
  if (url.endsWith('/dispatches')) return new Response(null, { status: 204 });
  if (url.includes('/actions/workflows/bench-e2e.yml/runs')) {
    return json({
      workflow_runs: [
        {
          id: 77,
          display_title: `Remote evaluation ${requestId} https://github.com/acme/shop`,
          html_url: 'https://github.com/acme/codelens/actions/runs/77',
          status: 'completed',
          conclusion: 'success',
          created_at: new Date().toISOString(),
        },
        { id: 78, display_title: 'Some other run', html_url: '', status: 'completed' },
      ],
    });
  }
  if (url.endsWith('/actions/runs/77/artifacts')) {
    return json({
      artifacts: [
        {
          name: `remote-${requestId}`,
          size_in_bytes: zip.length,
          archive_download_url:
            'https://api.github.com/repos/acme/codelens/actions/artifacts/9/zip',
        },
      ],
    });
  }
  if (url.endsWith('/actions/artifacts/9/zip')) {
    // The first download drops on the network, like a flaky connection; it must be retried.
    if (zipFailures-- > 0) throw new TypeError('fetch failed');
    return new Response(zip);
  }
  return json({ message: 'Not Found' }, 404);
});

const app = createApp({
  prisma,
  queue,
  storage,
  logger,
  orgId,
  remote: { ...remote, fetch: fakeGitHub, retryMs: 100 },
});
const api = await signedIn(app);

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'codelens-remote-test-'));
  const submission = await prisma.submission.create({
    data: {
      orgId,
      submitterName: 'acme/shop',
      source: 'url',
      repoUrl: 'https://github.com/acme/shop',
    },
  });
  const evaluation = await prisma.evaluation.create({
    data: {
      submissionId: submission.id,
      status: 'completed',
      runResult: 'running',
      stage: 'scoring',
    },
  });
  evaluationId = evaluation.id;
  await storage.putText(`${orgId}/${evaluationId}/logs/boot.log`, 'ok\n');
  await exportBundle({ prisma, storage, orgId, dir, evaluationIds: [evaluationId] });
  zip = await zipBundle(dir);
  // The evaluation now only exists "on GitHub".
  await prisma.submission.delete({ where: { id: submission.id } });
  await storage.delete(`${orgId}/${evaluationId}/logs/boot.log`);
});

afterAll(async () => {
  await prisma.evaluation
    .findUnique({ where: { id: evaluationId }, select: { submissionId: true } })
    .then((e) => e && prisma.submission.delete({ where: { id: e.submissionId } }));
  const state = await storage.getJson<Record<string, unknown>>('dev-remote/imports.json');
  delete state[requestId];
  await storage.putJson('dev-remote/imports.json', state);
  await rm(dir, { recursive: true, force: true });
  await queue.close();
  storage.destroy();
});

describe('remote evaluations (development)', () => {
  it('starts the workflow with the normalised URL and a request id', async () => {
    const res = await api
      .post('/dev/remote-evaluations')
      .send({ repoUrl: 'https://github.com/Acme/Shop.git' })
      .expect(202);
    expect(res.body.requestId).toMatch(/^[a-f0-9]{12}$/);
    const dispatch = calls.find((c) => c.url.endsWith('/dispatches'))!;
    expect(dispatch.url).toBe(
      'https://api.github.com/repos/acme/codelens/actions/workflows/bench-e2e.yml/dispatches',
    );
    expect(dispatch.body).toEqual({
      ref: 'main',
      inputs: { repo_url: 'https://github.com/Acme/Shop', request_id: res.body.requestId },
    });
    expect(dispatch.auth).toBe('Bearer test-token');
  });

  it('refuses URLs that are not public GitHub or GitLab repositories', async () => {
    await api
      .post('/dev/remote-evaluations')
      .send({ repoUrl: 'https://example.com/a/b' })
      .expect(400);
  });

  it('imports a finished run once, then links it', async () => {
    const first = await api.get('/dev/remote-evaluations').expect(200);
    expect(first.body.runs).toHaveLength(1);
    expect(first.body.runs[0]).toMatchObject({
      requestId,
      repoUrl: 'https://github.com/acme/shop',
    });

    let run = first.body.runs[0];
    for (let i = 0; i < 50 && !run.evaluationId; i++) {
      await new Promise((r) => setTimeout(r, 200));
      run = (await api.get('/dev/remote-evaluations')).body.runs[0];
    }
    expect(run).toMatchObject({ evaluationId, error: null, importing: false });
    expect(calls.filter((c) => c.url.endsWith('/zip')).length).toBe(2);
    expect(await prisma.evaluation.findUnique({ where: { id: evaluationId } })).not.toBeNull();
    expect(await storage.getText(`${orgId}/${evaluationId}/logs/boot.log`)).toBe('ok\n');

    const downloads = calls.filter((c) => c.url.endsWith('/zip')).length;
    await api.get('/dev/remote-evaluations').expect(200);
    expect(calls.filter((c) => c.url.endsWith('/zip')).length).toBe(downloads);
  });

  it('is not mounted without the remote config', async () => {
    const plain = createApp({ prisma, queue, storage, logger, orgId });
    await request(plain).get('/dev/remote-evaluations').expect(404);
  });

  it('keeps the token out of responses', async () => {
    const res = await api.get('/dev/remote-evaluations');
    expect(JSON.stringify(res.body)).not.toContain('test-token');
    expect(await readFile(join(dir, 'bundle.json'), 'utf8')).not.toContain('test-token');
  });
});
