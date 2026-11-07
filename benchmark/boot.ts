/**
 * Phase 6 exit gate: install every supported benchmark repo, then boot it with no .env at all
 * (synthesised values + shim + fallback ladder) and count how many reach Tier 1–3 (gate ≥ 70%).
 *
 *   npm run bench:boot                       # all supported repos
 *   npm run bench:boot -- --only <id>        # one repo, with per-tier detail
 *   npm run bench:boot -- --limit 5          # first N repos
 *   npm run bench:boot -- --concurrency 2    # sandboxes at once (default 2)
 *
 * Projects' code runs here, but only inside sandboxes (no internet while booting).
 */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { bootProject, type BootResult } from '@codelens/runtime';
import { ensureProxy, PROXY, removeVolume, sandboxConfigFromEnv } from '@codelens/sandbox';
import { runInstall } from '@codelens/setup';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchDir, materialize, pool } from './clone';
import { BenchmarkFileSchema } from './schema';

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    limit: { type: 'string' },
    concurrency: { type: 'string', default: '2' },
  },
});
const GATE = 0.7;
const config = sandboxConfigFromEnv();

type Row = {
  id: string;
  installed: boolean;
  tier: 1 | 2 | 3 | 4 | null;
  label?: string;
  reason?: string;
  how?: string;
  attempts?: string[];
  harness?: string;
  env?: { synthesised: number; runtime: number };
  mocks?: string[];
  exitsBlocked?: number;
  mongo?: string | null;
  ms: number;
  error?: string;
};

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
let repos = file.repos.filter(
  (r) => r.layout !== 'unsupported' && (!args.only || r.id === args.only),
);
if (args.limit) repos = repos.slice(0, Number(args.limit));
console.log(
  `Booting ${repos.length} repos with no .env (runtime: ${config.runtime ?? 'default'}, concurrency ${args.concurrency})\n`,
);

/** Install needs the npm proxy online; a dropped connection must not look like a bad repo. */
async function proxyOnline() {
  await ensureProxy(config);
  const res = await config.docker.run(
    [
      'exec',
      PROXY.container,
      'wget',
      '-q',
      '-T',
      '10',
      '-O',
      '/dev/null',
      'https://registry.npmjs.org/is-number',
    ],
    { timeoutMs: 30_000 },
  );
  return res.code === 0;
}
async function waitForUplink() {
  for (let i = 0; i < 20; i++) {
    if (await proxyOnline()) return true;
    if (i === 0) console.log('     (npm proxy has no internet; waiting)');
    await new Promise((r) => setTimeout(r, 15_000));
  }
  return false;
}

async function attempt(repo: (typeof repos)[number]): Promise<Row> {
  const t0 = Date.now();
  const evaluationId = `boot${repo.id.replace(/[^a-z0-9]/g, '').slice(0, 30)}`;
  const volumeName = `codelens-bench-boot-${repo.id.slice(0, 36)}`;
  let volume: string | null = null;
  try {
    const { src, commitSha } = await materialize(repo);
    const tree = await loadTree(src);
    const detected = await detectProject(tree, {
      source: { type: 'url', repoUrl: repo.repoUrl, commitSha },
    });
    const { manifest } = await analyzeProject(tree, detected, {
      projectDir: src,
      eslint: false,
      audit: false,
    });
    const install = await runInstall({
      evaluationId,
      manifest,
      projectDir: src,
      files: new Set(tree.files),
      config,
      volumeName,
    });
    volume = install.volume;
    if (!install.ok || !install.volume) {
      console.log(`NOIN ${repo.id.padEnd(46)} install failed (${install.failure?.category})`);
      return { id: repo.id, installed: false, tier: null, ms: Date.now() - t0 };
    }
    const r: BootResult = await bootProject({
      evaluationId,
      manifest,
      read: (f) => tree.read(f),
      config,
      volume: install.volume,
      node: install.node,
    });
    const up = r.attempts.find((a) => a.outcome === 'up');
    const row: Row = {
      id: repo.id,
      installed: true,
      tier: r.tier,
      label: r.label,
      reason: r.reason,
      how: r.plan ? `${r.plan.how}: ${r.plan.command} (in ${r.plan.dir})` : undefined,
      attempts: r.attempts.map((a) => `${a.tier}:${a.outcome}`),
      harness: up?.harness ? `${up.harness.mode} (${up.harness.routes} routes)` : undefined,
      env: {
        synthesised: r.env.filter((e) => e.source === 'synthesised').length,
        runtime: r.env.filter((e) => e.source === 'runtime').length,
      },
      mocks: r.mocks.map((m) => `${m.service} ${m.method} x${m.count}`),
      exitsBlocked: r.exitsBlocked.length,
      mongo: r.mongo.version,
      ms: Date.now() - t0,
    };
    if (args.only) {
      for (const a of r.attempts) {
        console.log(
          `   tier ${a.tier} ${a.outcome.padEnd(7)} ${Math.round(a.durationMs / 1000)}s  $ ${a.command}`,
        );
        if (a.harness) console.log(`   harness: ${JSON.stringify(a.harness).slice(0, 600)}`);
        console.log(`   --- log tail ---\n${a.log.slice(-1500)}\n`);
      }
      console.log(`   env: ${r.env.map((e) => `${e.key}(${e.source})`).join(', ')}`);
    }
    console.log(
      `T${r.tier}   ${repo.id.padEnd(46)} ${String(Math.round(row.ms / 1000)).padStart(4)}s  ${row.attempts?.join(' ')}  ${r.tier > 1 ? (r.reason ?? '').slice(0, 110) : ''}`,
    );
    return row;
  } catch (e) {
    console.log(`ERR  ${repo.id.padEnd(46)} ${(e as Error).message.slice(0, 200)}`);
    return {
      id: repo.id,
      installed: false,
      tier: null,
      ms: Date.now() - t0,
      error: (e as Error).message,
    };
  } finally {
    await removeVolume(config, volume ?? `${volumeName}-n20`).catch(() => {});
  }
}

const rows = await pool(repos, Number(args.concurrency), async (repo): Promise<Row> => {
  if (!(await waitForUplink())) {
    return { id: repo.id, installed: false, tier: null, ms: 0, error: 'npm proxy had no internet' };
  }
  const first = await attempt(repo);
  if (first.installed || (await proxyOnline())) return first;
  console.log(`     (connection dropped during ${repo.id}; retrying it)`);
  await waitForUplink();
  return attempt(repo);
});

const reached = rows.filter((r) => r.tier !== null && r.tier <= 3).length;
const installed = rows.filter((r) => r.installed).length;
const rate = rows.length ? reached / rows.length : 0;
const byTier: Record<string, number> = {};
for (const r of rows) {
  const k = r.tier === null ? 'not installed' : `tier ${r.tier}`;
  byTier[k] = (byTier[k] ?? 0) + 1;
}
const times = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\nReached Tier 1–3: ${reached}/${rows.length} (${(rate * 100).toFixed(1)}%)   gate ≥ ${GATE * 100}%`,
);
console.log(
  `Of installed repos: ${reached}/${installed} (${installed ? ((reached / installed) * 100).toFixed(1) : 0}%)`,
);
console.log(`By tier: ${JSON.stringify(byTier)}`);
console.log(
  `Time per repo (install + boot): p50 ${Math.round((times[Math.floor(times.length / 2)] ?? 0) / 1000)}s  max ${Math.round((times.at(-1) ?? 0) / 1000)}s`,
);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `boot-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
process.exitCode = rate >= GATE ? 0 : 1;
