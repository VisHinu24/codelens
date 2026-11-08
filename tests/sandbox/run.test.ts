/**
 * Phase 7: runtime verification on real projects inside the sandbox (gVisor in CI).
 * Each fixture is installed through the npm proxy, then run with no .env: backend, seed data,
 * frontend, health window, classification. Needs Docker + sandbox images, and internet for the proxy.
 */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { runFindings, runProject, type RunResult } from '@codelens/runtime';
import { removeVolume, sandboxConfigFromEnv, sandboxResources } from '@codelens/sandbox';
import { runInstall } from '@codelens/setup';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const config = sandboxConfigFromEnv();
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'run');

async function run(name: string): Promise<RunResult> {
  const dir = join(fixtures, name);
  const tree = await loadTree(dir);
  const detected = await detectProject(tree, { source: { type: 'zip' } });
  const { manifest } = await analyzeProject(tree, detected, {
    projectDir: dir,
    eslint: false,
    audit: false,
  });
  const evaluationId = `run${randomUUID().replace(/-/g, '').slice(0, 16)}`;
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
  try {
    return await runProject({
      evaluationId,
      manifest,
      read: (f) => tree.read(f),
      files: tree.files,
      config,
      volume: install.volume!,
      node: install.node,
      tierTimeoutMs: 30_000,
      healthWindowMs: 25_000,
    });
  } finally {
    await removeVolume(config, install.volume!);
    expect(await sandboxResources(config.docker, evaluationId)).toEqual([]);
  }
}

describe('runtime verification', () => {
  it('split layout: backend + Vite dev server running, seeded by the project script', async () => {
    const r = await run('split-vite');
    expect(r.causes).toEqual([]);
    expect(r.status).toBe('running');
    expect(r.label).toBe('Running');
    expect(r.backend).toMatchObject({ port: 5000, codePorts: [5000] });
    expect(r.backend.health).toMatchObject({ ok: true, alive: true, answering: true });
    expect(r.backend.health!.watchedMs).toBeGreaterThanOrEqual(25_000);
    expect(r.backend.startupMs).toBeGreaterThan(0);

    expect(r.frontend).toMatchObject({ dir: 'client', tool: 'vite', mode: 'dev', port: 5173 });
    expect(r.frontend!.health).toMatchObject({ ok: true });

    expect(r.seed).toMatchObject({
      source: 'project',
      script: { command: 'npm run data:import', exitCode: 0 },
      inserted: 3,
    });
    expect(r.seed!.counts).toMatchObject({ 'codelens.products': 3 });

    const { findings } = runFindings(r, { result: 'run.json', logs: {}, logText: {} });
    expect(findings.map((f) => f.title)).toEqual([
      'Project runs: health check passed',
      "Database seeded with the project's own seed script",
    ]);
  }, 600_000);

  it('a backend that dies after starting: Failed, crashed_after_start, stack kept; data generated from schemas', async () => {
    const r = await run('crash-later');
    expect(r.boot.tier).toBe(1);
    expect(r.frontend).toBeNull();
    expect(r.status).toBe('failed');
    expect(r.causes).toEqual([
      {
        part: 'backend',
        category: 'crashed_after_start',
        detail: "TypeError: Cannot read properties of undefined (reading 'retries')",
      },
    ]);
    expect(r.backend.health).toMatchObject({ ok: false, alive: false });
    expect(r.backend.crash?.stack[0]).toMatch(/server\.js:\d+/);

    // No seed script: two documents per model, built from the real schemas.
    expect(r.seed).toMatchObject({ source: 'generated', inserted: 4 });
    expect(r.seed!.models).toHaveLength(2);
    expect(r.seed!.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'User', collection: 'users', inserted: 2, how: 'model' }),
        expect.objectContaining({ name: 'Order', collection: 'orders', inserted: 2, how: 'model' }),
      ]),
    );
  }, 600_000);
});
