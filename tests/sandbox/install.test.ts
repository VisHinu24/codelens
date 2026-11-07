/**
 * Phase 5: the install ladder against real installs inside the sandbox (via the npm proxy).
 * Needs Docker + sandbox images, and internet for the proxy.
 */
import { detectProject, loadTree } from '@codelens/analyzers';
import { removeVolume, sandboxConfigFromEnv, sandboxResources } from '@codelens/sandbox';
import { runInstall, setupFindings, type SetupResult } from '@codelens/setup';
import { randomUUID } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const config = sandboxConfigFromEnv();
const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'install');

async function install(name: string): Promise<SetupResult> {
  const dir = join(fixtures, name);
  const tree = await loadTree(dir);
  const manifest = await detectProject(tree, { source: { type: 'zip' } });
  const evaluationId = `inst${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const result = await runInstall({
    evaluationId,
    manifest,
    projectDir: dir,
    files: new Set(tree.files),
    config,
    volumeName: `codelens-test-${evaluationId}`,
    budgetMs: 8 * 60_000,
  });
  if (result.volume) await removeVolume(config, result.volume);
  // Only the kept volume may outlive the sandbox; once removed, nothing is left.
  expect(await sandboxResources(config.docker, evaluationId)).toEqual([]);
  return result;
}

const rungs = (r: SetupResult) =>
  r.attempts.map((a) => `${a.rung}@${a.node}:${a.ok ? 'ok' : a.failure}`);

describe('install ladder', () => {
  it('clean lockfile: the first rung (npm ci) works', async () => {
    const r = await install('clean');
    expect(r.ok).toBe(true);
    expect(r.targets).toEqual([
      expect.objectContaining({ dir: '.', pm: 'npm', ok: true, rung: 'lockfile' }),
    ]);
    expect(r.attempts).toHaveLength(1);
  }, 600_000);

  it('stale lockfile: npm ci fails, plain install works, and it is reported', async () => {
    const r = await install('stale-lock');
    expect(rungs(r)).toEqual([`lockfile@${r.node}:lockfile_out_of_sync`, `plain@${r.node}:ok`]);
    const { findings } = setupFindings(
      r,
      r.attempts.map((_, i) => `logs/install-${i}.log`),
    );
    expect(findings.map((f) => f.title)).toContain('Lockfile is out of date in the project root');
  }, 600_000);

  it('peer dependency conflict: needs --legacy-peer-deps', async () => {
    const r = await install('peer-conflict');
    expect(r.ok).toBe(true);
    expect(r.targets[0]).toMatchObject({ rung: 'legacy_peer_deps' });
    expect(r.attempts[0]).toMatchObject({ rung: 'plain', failure: 'peer_dependency_conflict' });
  }, 600_000);

  it('git dependency: blocked by the sandbox, and the ladder stops early', async () => {
    const r = await install('git-dep');
    expect(r.ok).toBe(false);
    expect(r.failure).toMatchObject({ category: 'network_blocked' });
    expect(new Set(r.attempts.map((a) => a.node)).size).toBe(1); // no pointless Node retries
    expect(r.volume).toBeNull();
  }, 600_000);

  it('wrong Node version: works on the version engines asks for', async () => {
    const r = await install('engine');
    expect(r.nodeDetected).toBe('20');
    expect(r.ok).toBe(true);
    expect(r.node).toBe('16');
    expect(r.targets[0]).toMatchObject({ rung: 'alt_node' });
    expect(r.attempts.find((a) => a.node === '20')?.failure).toBe('engine_mismatch');
  }, 900_000);
});
