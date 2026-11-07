/**
 * Phase 5 exit gate: install every supported benchmark repo inside the sandbox
 * (gVisor when SANDBOX_RUNTIME=runsc) and measure how many succeed (gate ≥ 85%).
 *
 *   npm run bench:install                       # all supported repos
 *   npm run bench:install -- --only <id>        # one repo, with per-attempt detail
 *   npm run bench:install -- --limit 5          # first N repos
 *   npm run bench:install -- --concurrency 2    # sandboxes at once (default 2)
 *
 * Install scripts of real projects run here, but only inside sandboxes.
 */
import { detectProject, loadTree } from '@codelens/analyzers';
import { ensureProxy, PROXY, removeVolume, sandboxConfigFromEnv } from '@codelens/sandbox';
import { runInstall, type SetupResult } from '@codelens/setup';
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
const GATE = 0.85;
const config = sandboxConfigFromEnv();

type Row = {
  id: string;
  ok: boolean;
  ms: number;
  nodeDetected?: string;
  node?: string;
  targets?: SetupResult['targets'];
  attempts?: number;
  failure?: SetupResult['failure'];
  watch?: { network: number; files: number; commands: number };
  failedLogTail?: string;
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
  `Installing ${repos.length} repos (runtime: ${config.runtime ?? 'default'}, concurrency ${args.concurrency})\n`,
);

/** Can the npm proxy reach npmjs.org right now? (A flaky connection must not look like a bad repo.) */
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
    if (i === 0)
      console.log('     (npm proxy has no internet; waiting for the connection to come back)');
    await new Promise((r) => setTimeout(r, 15_000));
  }
  return false;
}

let outages = 0;
const rows = await pool(repos, Number(args.concurrency), async (repo): Promise<Row> => {
  if (!(await waitForUplink())) {
    return { id: repo.id, ok: false, ms: 0, error: 'npm proxy had no internet for 5 minutes' };
  }
  const first = await attemptRepo(repo);
  if (first.ok || (await proxyOnline())) return first;
  // The connection dropped during this repo: retry once it's back, so it isn't counted as a failure.
  outages++;
  console.log(`     (connection dropped during ${repo.id}; retrying it)`);
  await waitForUplink();
  return attemptRepo(repo);
});

async function attemptRepo(repo: (typeof repos)[number]): Promise<Row> {
  const t0 = Date.now();
  const volumeName = `codelens-bench-${repo.id.slice(0, 40)}`;
  try {
    const { src, commitSha } = await materialize(repo);
    const tree = await loadTree(src);
    const manifest = await detectProject(tree, {
      source: { type: 'url', repoUrl: repo.repoUrl, commitSha },
    });
    const result = await runInstall({
      evaluationId: `bench${repo.id.replace(/[^a-z0-9]/g, '').slice(0, 30)}`,
      manifest,
      projectDir: src,
      files: new Set(tree.files),
      config,
      volumeName,
    });
    if (result.volume) await removeVolume(config, result.volume);
    const failed = result.attempts.filter((a) => !a.ok).at(-1);
    const row: Row = {
      id: repo.id,
      ok: result.ok,
      ms: Date.now() - t0,
      nodeDetected: result.nodeDetected,
      node: result.node,
      targets: result.targets,
      attempts: result.attempts.length,
      failure: result.failure,
      watch: {
        network: result.watch.network.length,
        files: result.watch.files.length,
        commands: result.watch.commands.length,
      },
      failedLogTail: result.ok ? undefined : failed?.log.slice(-1500),
    };
    if (args.only) {
      for (const a of result.attempts) {
        console.log(
          `   ${a.ok ? 'ok  ' : 'FAIL'} ${a.target.padEnd(12)} ${a.rung.padEnd(17)} node ${a.node}  ${Math.round(a.durationMs / 1000)}s  ${a.failure ?? ''}  $ ${a.command}`,
        );
      }
      if (failed) console.log(`\n--- last failed log ---\n${failed.log.slice(-2500)}\n`);
    }
    const t = result.targets
      .map((x) => `${x.dir}:${x.ok ? x.rung : `FAIL(${x.failure})`}`)
      .join(' ');
    console.log(
      `${result.ok ? 'ok  ' : 'FAIL'} ${repo.id.padEnd(46)} ${String(Math.round(row.ms / 1000)).padStart(4)}s  node ${result.nodeDetected}→${result.node}  ${t}`,
    );
    return row;
  } catch (e) {
    console.log(`ERR  ${repo.id.padEnd(46)} ${(e as Error).message.slice(0, 200)}`);
    await removeVolume(config, volumeName).catch(() => {});
    return { id: repo.id, ok: false, ms: Date.now() - t0, error: (e as Error).message };
  }
}

const ok = rows.filter((r) => r.ok).length;
const rate = rows.length ? ok / rows.length : 0;
const rungs: Record<string, number> = {};
const failures: Record<string, number> = {};
for (const r of rows) {
  for (const t of r.targets ?? []) {
    if (t.ok) rungs[t.rung ?? '?'] = (rungs[t.rung ?? '?'] ?? 0) + 1;
    else failures[t.failure ?? 'unknown'] = (failures[t.failure ?? 'unknown'] ?? 0) + 1;
  }
  if (r.error) failures.error = (failures.error ?? 0) + 1;
}
const times = rows.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\nInstalled: ${ok}/${rows.length} (${(rate * 100).toFixed(1)}%)   gate ≥ ${GATE * 100}%`,
);
console.log(`Rung that worked (per folder): ${JSON.stringify(rungs)}`);
console.log(`Repos retried after a connection drop: ${outages}`);
console.log(`Failures (per folder):          ${JSON.stringify(failures)}`);
console.log(
  `Time per repo: p50 ${Math.round((times[Math.floor(times.length / 2)] ?? 0) / 1000)}s  max ${Math.round((times.at(-1) ?? 0) / 1000)}s`,
);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `install-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
process.exitCode = rate >= GATE ? 0 : 1;
