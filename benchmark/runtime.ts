/**
 * Phase 7 exit gate (key milestone): install every supported benchmark repo, then run it with no
 * human input and no .env: backend (fallback ladder), seed data, frontend, 60 s health check.
 * Auto-run = classified Running (gate ≥ 70%).
 *
 *   npm run bench:runtime                       # all supported repos
 *   npm run bench:runtime -- --only <id>        # one repo, with per-step detail
 *   npm run bench:runtime -- --limit 5          # first N repos
 *   npm run bench:runtime -- --from <id>        # start at a repo (resume)
 *   npm run bench:runtime -- --concurrency 2    # sandboxes at once (default 2)
 *
 * Projects' code runs here, but only inside sandboxes (no internet while running).
 */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { runProject, type RunResult } from '@codelens/runtime';
import { removeVolume, sandboxConfigFromEnv } from '@codelens/sandbox';
import { runInstall } from '@codelens/setup';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchDir, materialize, pool } from './clone';
import { BenchmarkFileSchema } from './schema';
import { proxyOnline, waitForUplink } from './uplink';

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    limit: { type: 'string' },
    from: { type: 'string' },
    concurrency: { type: 'string', default: '2' },
  },
});
const GATE = 0.7;
const config = sandboxConfigFromEnv();

type Row = {
  id: string;
  layout: string;
  installed: boolean;
  status: RunResult['status'] | null;
  causes?: string[];
  tier?: number;
  backend?: { port?: number; portSource?: string; startupMs?: number; healthy: boolean };
  frontend?: { mode: string | null; port?: number; startupMs?: number; healthy: boolean } | null;
  seed?: { source: string; inserted: number; reason?: string } | null;
  prebuild?: number | null;
  ms: number;
  error?: string;
};

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
let repos = file.repos.filter(
  (r) => r.layout !== 'unsupported' && (!args.only || r.id === args.only),
);
if (args.from)
  repos = repos.slice(
    Math.max(
      0,
      repos.findIndex((r) => r.id === args.from),
    ),
  );
if (args.limit) repos = repos.slice(0, Number(args.limit));
console.log(
  `Running ${repos.length} repos with no .env (runtime: ${config.runtime ?? 'default'}, concurrency ${args.concurrency})\n`,
);

async function attempt(repo: (typeof repos)[number]): Promise<Row> {
  const t0 = Date.now();
  const evaluationId = `run${repo.id.replace(/[^a-z0-9]/g, '').slice(0, 30)}`;
  const volumeName = `codelens-bench-run-${repo.id.slice(0, 36)}`;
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
      console.log(`NOIN    ${repo.id.padEnd(46)} install failed (${install.failure?.category})`);
      return {
        id: repo.id,
        layout: repo.layout,
        installed: false,
        status: null,
        ms: Date.now() - t0,
      };
    }
    const r = await runProject({
      evaluationId,
      manifest,
      read: (f) => tree.read(f),
      files: tree.files,
      config,
      volume: install.volume,
      node: install.node,
    });
    const row: Row = {
      id: repo.id,
      layout: repo.layout,
      installed: true,
      status: r.status,
      causes: r.causes.map((c) => `${c.part}:${c.category}: ${c.detail.slice(0, 160)}`),
      tier: r.boot.tier,
      backend: {
        port: r.backend.port,
        portSource: r.backend.portSource,
        startupMs: r.backend.startupMs,
        healthy: !!r.backend.health?.ok,
      },
      frontend: r.frontend && {
        mode: r.frontend.mode,
        port: r.frontend.port,
        startupMs: r.frontend.startupMs,
        healthy: !!r.frontend.health?.ok,
      },
      seed: r.seed && { source: r.seed.source, inserted: r.seed.inserted, reason: r.seed.reason },
      prebuild: r.prebuild ? r.prebuild.exitCode : undefined,
      ms: Date.now() - t0,
    };
    if (args.only) {
      for (const a of r.boot.attempts)
        console.log(
          `   backend tier ${a.tier} ${a.outcome.padEnd(7)} ${Math.round(a.durationMs / 1000)}s  $ ${a.command}`,
        );
      if (r.prebuild)
        console.log(`   prebuild exit ${r.prebuild.exitCode}\n${r.prebuild.log.slice(-1500)}`);
      console.log(`   backend health: ${JSON.stringify(r.backend.health)}`);
      if (r.backend.crash)
        console.log(`   crash: ${JSON.stringify(r.backend.crash, null, 1).slice(0, 1500)}`);
      for (const a of r.frontend?.attempts ?? []) {
        console.log(
          `   frontend ${a.kind} ${a.outcome} port=${a.port ?? '-'} ${Math.round(a.durationMs / 1000)}s  $ ${a.command}`,
        );
        console.log(`   --- log tail ---\n${a.log.slice(-1500)}\n`);
      }
      console.log(`   frontend health: ${JSON.stringify(r.frontend?.health ?? null)}`);
      console.log(`   seed: ${JSON.stringify({ ...r.seed, log: r.seed?.log.slice(-800) })}`);
      const up = r.boot.attempts.find((a) => a.outcome === 'up') ?? r.boot.attempts[0];
      if (up) console.log(`   --- backend log tail ---\n${up.log.slice(-1500)}\n`);
    }
    const tag = r.status === 'running' ? 'RUN ' : r.status === 'partial' ? 'PART' : 'FAIL';
    console.log(
      `${tag}    ${repo.id.padEnd(46)} ${String(Math.round(row.ms / 1000)).padStart(4)}s  be:T${r.boot.tier}${row.backend?.healthy ? '+' : '-'} fe:${r.frontend ? `${r.frontend.mode ?? 'none'}${row.frontend?.healthy ? '+' : '-'}` : 'n/a'} seed:${r.seed?.source ?? '-'}  ${(row.causes ?? []).join(' | ').slice(0, 160)}`,
    );
    return row;
  } catch (e) {
    console.log(`ERR     ${repo.id.padEnd(46)} ${(e as Error).message.slice(0, 200)}`);
    if (args.only) console.log((e as Error).stack);
    return {
      id: repo.id,
      layout: repo.layout,
      installed: false,
      status: null,
      ms: Date.now() - t0,
      error: (e as Error).message,
    };
  } finally {
    await removeVolume(config, volume ?? `${volumeName}-n20`).catch(() => {});
  }
}

const rows = await pool(repos, Number(args.concurrency), async (repo): Promise<Row> => {
  if (!(await waitForUplink(config))) {
    return {
      id: repo.id,
      layout: repo.layout,
      installed: false,
      status: null,
      ms: 0,
      error: 'npm proxy had no internet',
    };
  }
  const first = await attempt(repo);
  if (first.installed || (await proxyOnline(config))) return first;
  console.log(`     (connection dropped during ${repo.id}; retrying it)`);
  await waitForUplink(config);
  return attempt(repo);
});

const count = (f: (r: Row) => boolean) => rows.filter(f).length;
const running = count((r) => r.status === 'running');
const partial = count((r) => r.status === 'partial');
const installed = count((r) => r.installed);
const rate = rows.length ? running / rows.length : 0;
const pct = (n: number, d: number) => (d ? ((n / d) * 100).toFixed(1) : '0');
const causes: Record<string, number> = {};
for (const r of rows)
  for (const c of r.causes ?? []) {
    const k = c.split(':').slice(0, 2).join(':');
    causes[k] = (causes[k] ?? 0) + 1;
  }
const times = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\nAuto-run (Running): ${running}/${rows.length} (${pct(running, rows.length)}%)   gate ≥ ${GATE * 100}%`,
);
console.log(
  `Running or partially running: ${running + partial}/${rows.length} (${pct(running + partial, rows.length)}%)`,
);
console.log(`Of installed repos: ${running}/${installed} (${pct(running, installed)}%) running`);
console.log(
  `Status: running ${running}, partial ${partial}, failed ${count((r) => r.status === 'failed')}, not installed ${count((r) => r.status === null)}`,
);
console.log(`Root causes: ${JSON.stringify(causes)}`);
console.log(
  `Seed: project ${count((r) => r.seed?.source === 'project')}, generated ${count((r) => r.seed?.source === 'generated')}, none ${count((r) => r.seed?.source === 'none')}`,
);
console.log(
  `Time per repo (install + run): p50 ${Math.round((times[Math.floor(times.length / 2)] ?? 0) / 1000)}s  max ${Math.round((times.at(-1) ?? 0) / 1000)}s`,
);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `runtime-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
process.exitCode = rate >= GATE ? 0 : 1;
