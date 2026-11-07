/**
 * Phase 6: the M3a fallback ladder on real projects inside the sandbox (gVisor in CI).
 * Each fixture is installed through the npm proxy, then booted with no .env at all.
 * Needs Docker + sandbox images, and internet for the proxy.
 */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { removeVolume, sandboxConfigFromEnv, sandboxResources } from '@codelens/sandbox';
import { bootFindings, bootProject, type BootResult } from '@codelens/runtime';
import { runInstall } from '@codelens/setup';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const config = sandboxConfigFromEnv();
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'boot');

async function boot(name: string, evaluator?: Record<string, string>): Promise<BootResult> {
  const dir = join(fixtures, name);
  const tree = await loadTree(dir);
  const detected = await detectProject(tree, { source: { type: 'zip' } });
  const { manifest } = await analyzeProject(tree, detected, {
    projectDir: dir,
    eslint: false,
    audit: false,
  });
  const evaluationId = `boot${randomUUID().replace(/-/g, '').slice(0, 16)}`;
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
    return await bootProject({
      evaluationId,
      manifest,
      read: (f) => tree.read(f),
      config,
      volume: install.volume!,
      node: install.node,
      evaluator,
      tierTimeoutMs: 30_000,
    });
  } finally {
    await removeVolume(config, install.volume!);
    expect(await sandboxResources(config.docker, evaluationId)).toEqual([]);
  }
}

const tiers = (r: BootResult) => r.attempts.map((a) => `${a.tier}:${a.outcome}`);

describe('boot ladder (no .env)', () => {
  it('Tier 1: secret synthesised, hard-coded Atlas URI redirected to the sandbox MongoDB', async () => {
    const r = await boot('tier1-atlas');
    expect(tiers(r)).toEqual(['1:up']);
    expect(r).toMatchObject({ tier: 1, label: 'Verified' });
    expect(r.env.find((e) => e.key === 'JWT_SECRET')?.value).toMatch(/^[0-9a-f]{64}$/);
    expect(r.mongo.redirects).toEqual([
      {
        from: 'mongodb+srv://***@cluster0.abcde.mongodb.net/shop',
        to: 'mongodb://mongo:27017/shop',
      },
    ]);
    // The real password in the code is never stored.
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });

  it('Tier 2: SMTP and Stripe checks pass once services are mocked; calls are recorded', async () => {
    const r = await boot('tier2-services');
    expect(tiers(r)).toEqual(['1:exited', '2:up']);
    expect(r).toMatchObject({ tier: 2, label: 'Verified (mocked services)' });
    expect(r.reason).toMatch(/exited at startup/);
    expect(r.mocks.map((m) => m.service).sort()).toEqual(['smtp', 'stripe']);
    const { findings } = bootFindings(r, { logs: { 1: 'l1', 2: 'l2' }, result: 'res' });
    expect(findings.map((f) => f.title)).toContain('Third-party services were mocked');
  });

  it('Tier 3: an ES-module app that crashes before listening is served in the harness', async () => {
    const r = await boot('tier3-esm-crash');
    expect(r).toMatchObject({ tier: 3, label: 'Verified in harness' });
    const up = r.attempts.at(-1)!;
    expect(up.harness).toMatchObject({ mode: 'app', routes: 1 });
    expect(up.harness?.entryError).toContain('invalid licence key');
    expect(r.env.find((e) => e.key === 'LICENSE_KEY')).toMatchObject({ source: 'synthesised' });
  });

  it('Tier 4: a syntax error everywhere means nothing runs, with the reason', async () => {
    const r = await boot('tier4-broken');
    expect(r.tier).toBe(4);
    expect(r.reason).toMatch(/SyntaxError/);
    expect(r.attempts.map((a) => a.outcome)).not.toContain('up');
  });

  it('evaluator values reach the app but never the result or logs', async () => {
    const r = await boot('tier1-atlas', { JWT_SECRET: 'evaluator-real-secret-value' });
    expect(r.tier).toBe(1);
    expect(r.env.find((e) => e.key === 'JWT_SECRET')).toEqual({
      key: 'JWT_SECRET',
      type: 'secret',
      source: 'evaluator',
    });
    expect(JSON.stringify(r)).not.toContain('evaluator-real-secret-value');
  });
});
