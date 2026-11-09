/**
 * Phase 8: API testing against a real backend in the sandbox (gVisor in CI).
 * The fixture has an auth flow (register → login → JWT), an admin-only route and planted bugs:
 * the register response returns the password hash, an auth middleware lets requests without a
 * token through, and an async handler without try/catch crashes the server on a malformed id.
 * Needs Docker + sandbox images, and internet for the npm proxy.
 */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { apiFindings, runProject, type ProjectRun } from '@codelens/runtime';
import { removeVolume, sandboxConfigFromEnv, sandboxResources } from '@codelens/sandbox';
import { runInstall } from '@codelens/setup';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const config = sandboxConfigFromEnv();
const dir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'api', 'shop');

describe('API testing', () => {
  it('auth flow, per-route results, planted bugs found, crash restarted', async () => {
    const tree = await loadTree(dir);
    const detected = await detectProject(tree, { source: { type: 'zip' } });
    const { manifest } = await analyzeProject(tree, detected, {
      projectDir: dir,
      eslint: false,
      audit: false,
    });
    const evaluationId = `api${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const install = await runInstall({
      evaluationId,
      manifest,
      projectDir: dir,
      files: new Set(tree.files),
      config,
      volumeName: `codelens-test-${evaluationId}`,
      budgetMs: 8 * 60_000,
    });
    expect(install.ok, 'fixture should install').toBe(true);
    let r: ProjectRun;
    try {
      r = await runProject({
        evaluationId,
        manifest,
        read: (f) => tree.read(f),
        files: tree.files,
        config,
        volume: install.volume!,
        node: install.node,
        tierTimeoutMs: 30_000,
        healthWindowMs: 10_000,
      });
    } finally {
      await removeVolume(config, install.volume!);
      expect(await sandboxResources(config.docker, evaluationId)).toEqual([]);
    }

    expect(r.boot.tier).toBe(1);
    const api = r.api!;
    expect(api.executed).toBe(true);
    // Every extracted route has a result.
    expect(api.routes).toHaveLength(manifest.routes.length);

    expect(api.auth).toMatchObject({
      register: { status: 201 },
      login: { status: 200 },
      tokenFrom: 'login',
      promoted: { isAdmin: true },
    });

    const by = (m: string, p: string) => api.routes.find((x) => x.method === m && x.path === p)!;
    const status = Object.fromEntries(api.routes.map((x) => [`${x.method} ${x.path}`, x.status]));
    expect(status).toEqual({
      'POST /api/users': 'fail', // password hash in the response
      'POST /api/users/login': 'pass',
      'GET /api/products': 'pass',
      'GET /api/users/me': 'pass',
      'POST /api/products': 'pass', // admin only: works because the test user was promoted
      'GET /api/products/:id': 'fail', // malformed id crashes the server
      'PUT /api/products/:id': 'fail', // answers without a token
      'DELETE /api/products/:id': 'pass',
    });
    expect(by('POST', '/api/users').issues.map((i) => i.kind)).toContain('password_leak');
    expect(by('PUT', '/api/products/:id').issues.map((i) => i.kind)).toContain('unprotected');
    expect(by('GET', '/api/products/:id').issues.map((i) => i.kind)).toContain('crash');
    expect(api.restarts).toEqual([
      { routeId: by('GET', '/api/products/:id').routeId, case: 'bad_id', back: true },
    ]);

    // Negatives behave: no token → 401, wrong password → 401, duplicate → 400.
    const outcome = (m: string, p: string, k: string) => by(m, p).cases.find((c) => c.kind === k);
    expect(outcome('GET', '/api/users/me', 'no_auth')).toMatchObject({
      status: 401,
      outcome: 'ok',
    });
    expect(outcome('POST', '/api/users/login', 'wrong_password')).toMatchObject({ status: 401 });
    expect(outcome('POST', '/api/users', 'duplicate')).toMatchObject({ status: 400 });
    expect(outcome('POST', '/api/products', 'missing_field')).toMatchObject({ status: 400 });

    // Traces: request, status, latency and shape; the token is never stored.
    const t = api.traces[by('GET', '/api/products').cases[0]!.trace]!;
    expect(t.request).toMatchObject({ method: 'GET', url: '/api/products' });
    expect(t.response).toMatchObject({ status: 200 });
    expect(JSON.stringify(api.traces)).not.toMatch(
      /eyJ[\w-]+\.[\w-]+\.[\w-]+"?,?\s*"?(x-auth|authorization)/i,
    );
    for (const tr of api.traces) {
      expect(tr.request.headers.authorization ?? 'Bearer <test-user token>').toBe(
        'Bearer <test-user token>',
      );
    }

    const { findings } = apiFindings(api, manifest, { traces: 't.jsonl', result: 'r.json' });
    const titles = findings.map((f) => f.title);
    expect(titles).toContain('Protected route answers without a token: PUT /api/products/:id');
    expect(titles).toContain('Password (or its hash) returned in a response: POST /api/users');
    expect(titles).toContain('Request crashed the server: GET /api/products/:id');
  }, 900_000);
});
