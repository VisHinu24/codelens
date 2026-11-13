/**
 * Phase 13 exit gate (details per repo: benchmark/workdir/scoring/<id>.json): the same commit, run twice, scores within ±2 points. Each repo is analysed,
 * installed, run and API-tested twice from scratch (fresh volume each time), with no .env, then
 * scored with the default rubric (no viva, so Understanding is excluded and the weights
 * rescaled). Also checks that deterministic evidence decides at least 60% of the total.
 *
 *   npm run bench:scoring                        # all supported repos
 *   npm run bench:scoring -- --limit 12 | --only <id> | --from <id> | --concurrency 2
 */
import { lineCountsOf } from '@codelens/ai';
import { analyzeProject } from '@codelens/analyzers';
import {
  apiFindings,
  apiNotExecuted,
  apiPlan,
  bootFindings,
  runFindings,
  runProject,
  type ApiResult,
} from '@codelens/runtime';
import { removeVolume, sandboxConfigFromEnv } from '@codelens/sandbox';
import {
  combine,
  DEFAULT_RUBRIC_INPUT,
  redFlags,
  routeVerdict,
  scoreProject,
  understanding,
  type CategoryResult,
  type RunSummary,
  type ScoringFinding,
} from '@codelens/scoring';
import { setupFindings } from '@codelens/setup';
import type { Finding } from '@codelens/shared';
import { buildArchitecture, buildFeatureMap } from '@codelens/understanding';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchDir, pool } from './clone';
import { analyzeRepo, installRepo } from './prepare';
import { BenchmarkFileSchema, type BenchmarkRepo } from './schema';
import { proxyOnline, waitForUplink } from './uplink';

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    limit: { type: 'string' },
    from: { type: 'string' },
    concurrency: { type: 'string', default: '2' },
  },
});
const config = sandboxConfigFromEnv();
const TOLERANCE = 2;
const detailDir = join(benchDir, 'workdir', 'scoring');
await mkdir(detailDir, { recursive: true });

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
  `Scoring ${repos.length} repos twice each (runtime: ${config.runtime ?? 'default'}, concurrency ${args.concurrency})\n`,
);

type Scored = {
  total: number;
  band: string;
  raw: Record<string, number>;
  runStatus: string;
  causes: string[];
  api: { pass: number; fail: number; notExecuted: number };
  redFlags: number;
  deterministicShare: number;
  installed: boolean;
};

/** One full pass: analyse → install → run + API test → findings → score. */
async function scoreOnce(repo: BenchmarkRepo, pass: number): Promise<Scored> {
  const evaluationId = `score${pass}${repo.id.replace(/[^a-z0-9]/g, '').slice(0, 28)}`;
  const volumeName = `codelens-bench-score${pass}-${repo.id.slice(0, 32)}`;
  let volume: string | null = null;
  try {
    const project = await analyzeRepo(repo, { analyze: false });
    const { tree, src } = project;
    const read = (f: string) => tree.read(f);
    // Static analysis as the stage runs it (no npm audit: it needs the registry and changes daily).
    const res = await analyzeProject(tree, project.manifest, {
      projectDir: src,
      eslint: false,
      audit: false,
    });
    const manifest = res.manifest;
    const findings: Finding[] = [...res.findings];

    const install = await installRepo(
      { ...project, manifest },
      { config, evaluationId, volumeName },
    );
    volume = install.volume;
    findings.push(
      ...setupFindings(
        install,
        install.attempts.map((_, i) => `setup-${i}.log`),
      ).findings,
    );

    let run: RunSummary;
    let api: ApiResult;
    if (install.ok && install.volume) {
      const r = await runProject({
        evaluationId,
        manifest,
        read,
        files: tree.files,
        config,
        volume: install.volume,
        node: install.node,
      });
      run = {
        status: r.status,
        label: r.label,
        causes: r.causes,
        boot: { tier: r.boot.tier, label: r.boot.label, reason: r.boot.reason },
        backend: { health: r.backend.health },
        frontend: r.frontend && { health: r.frontend.health },
      };
      api = r.api ?? (await apiNotExecuted(manifest, read, 'The backend did not run.'));
      findings.push(...bootFindings(r.boot, { logs: {}, result: 'boot.json' }).findings);
      findings.push(...runFindings(r, { logs: {}, logText: {}, result: 'run.json' }).findings);
    } else {
      run = {
        status: 'failed',
        label: 'Failed',
        causes: [
          { part: 'install', category: 'install', detail: 'Dependencies could not be installed' },
        ],
        boot: { tier: 4, label: 'Not run' },
        backend: { health: null },
        frontend: null,
      };
      api = await apiNotExecuted(manifest, read, 'Dependencies could not be installed.');
    }
    if (manifest.routes.length)
      findings.push(
        ...apiFindings(api, manifest, { traces: 't.jsonl', result: 'api.json' }).findings,
      );

    const plan = await apiPlan(manifest, read);
    const uInput = {
      manifest,
      importGraph: res.importGraph,
      functions: res.functions,
      lineCounts: await lineCountsOf(tree),
      routeModels: Object.fromEntries(plan.routes.map((r) => [r.id, r.model])),
      routeRoles: Object.fromEntries(plan.routes.map((r) => [r.id, r.role])),
      routeRuns: api.routes.map((r) => ({
        routeId: r.routeId,
        status: r.status,
        reason: r.reason,
        latencyMs: r.latencyMs,
      })),
      fileText: () => undefined,
    };
    const scoringFindings: ScoringFinding[] = findings.map((f) => ({
      ...f,
      ruleId: f.ruleId ?? null,
    }));
    const results: CategoryResult[] = scoreProject({
      manifest,
      static: res.report,
      architecture: buildArchitecture(uInput),
      setup: install,
      run,
      api,
      features: buildFeatureMap(uInput).map((f) => ({
        name: f.name,
        status: f.status,
        routeIds: f.routes.filter((r) => r.owned).map((r) => r.id),
      })),
      findings: scoringFindings,
      artefacts: {},
    });
    // Full detail of the first pass, for `benchmark/scoring-demo.ts` and inspection.
    if (pass === 1)
      await writeFile(
        join(detailDir, `${repo.id}.json`),
        JSON.stringify(
          {
            results,
            findings: scoringFindings,
            routes: api.routes.map((r) => ({
              ...routeVerdict(r),
              method: r.method,
              path: r.path,
              reason: r.reason,
            })),
          },
          null,
          2,
        ),
      );
    const total = combine(
      [...results, understanding(null)].map((r) => ({ ...r, override: null })),
      DEFAULT_RUBRIC_INPUT,
    );
    return {
      total: total.total,
      band: total.band,
      raw: Object.fromEntries(results.map((r) => [r.category, r.raw])),
      runStatus: run.status,
      causes: run.causes.map((c) => `${c.part}/${c.category}: ${c.detail}`),
      api: { pass: api.summary.pass, fail: api.summary.fail, notExecuted: api.summary.notExecuted },
      redFlags: redFlags(scoringFindings).length,
      deterministicShare: total.deterministicShare,
      installed: install.ok,
    };
  } finally {
    await removeVolume(config, volume ?? `${volumeName}-n20`).catch(() => {});
  }
}

type Row = {
  id: string;
  runs: Scored[];
  diff: number | null;
  within: boolean;
  ms: number;
  error?: string;
};

async function attempt(repo: BenchmarkRepo): Promise<Row> {
  const t0 = Date.now();
  try {
    const a = await scoreOnce(repo, 1);
    const b = await scoreOnce(repo, 2);
    const diff = Math.round(Math.abs(a.total - b.total) * 10) / 10;
    const row = { id: repo.id, runs: [a, b], diff, within: diff <= TOLERANCE, ms: Date.now() - t0 };
    print(row);
    return row;
  } catch (e) {
    const msg = (e as Error).message;
    console.log(`ERR     ${repo.id.padEnd(46)} ${msg.slice(0, 200)}`);
    return { id: repo.id, runs: [], diff: null, within: false, ms: Date.now() - t0, error: msg };
  }
}

const fmt = (s: Scored) =>
  `${s.total.toFixed(1).padStart(5)} ${s.band.padEnd(10)} ${s.runStatus.padEnd(8)} api ${s.api.pass}/${s.api.fail}/${s.api.notExecuted}`;

function print(r: Row) {
  const [a, b] = r.runs;
  if (!a || !b) return;
  console.log(
    `${r.within ? 'OK  ' : 'DIFF'}    ${r.id.padEnd(46)} ${String(Math.round(r.ms / 1000)).padStart(4)}s  ${fmt(a)}  |  ${fmt(b)}  Δ ${r.diff}`,
  );
  if (!r.within || args.only) {
    for (const c of Object.keys(a.raw))
      if (a.raw[c] !== b.raw[c] || args.only)
        console.log(`        ${c.padEnd(14)} ${a.raw[c]} → ${b.raw[c]}`);
    for (const [i, s] of [a, b].entries())
      for (const cause of s.causes)
        console.log(`        run ${i + 1} cause  ${cause.slice(0, 300)}`);
  }
}

const rows = await pool(repos, Number(args.concurrency), async (repo): Promise<Row> => {
  if (!(await waitForUplink(config))) {
    console.log(`SKIP    ${repo.id} (npm proxy had no internet)`);
    return { id: repo.id, runs: [], diff: null, within: false, ms: 0, error: 'no uplink' };
  }
  const first = await attempt(repo);
  if (first.runs.length === 2 || (await proxyOnline(config))) return first;
  console.log(`     (connection dropped during ${repo.id}; retrying it)`);
  await waitForUplink(config);
  return attempt(repo);
});

const done = rows.filter((r) => r.runs.length === 2);
const within = done.filter((r) => r.within).length;
const diffs = done.map((r) => r.diff!).sort((x, y) => x - y);
const minShare = Math.min(...done.flatMap((r) => r.runs.map((s) => s.deterministicShare)));
const bands: Record<string, number> = {};
for (const r of done) bands[r.runs[0]!.band] = (bands[r.runs[0]!.band] ?? 0) + 1;
console.log(
  `\nGate (same commit twice within ±${TOLERANCE}): ${within}/${done.length} repos` +
    (rows.length > done.length ? ` (${rows.length - done.length} errored)` : '') +
    `   max Δ ${diffs.at(-1) ?? '-'}   median Δ ${diffs[Math.floor(diffs.length / 2)] ?? '-'}`,
);
console.log(`Deterministic share of the total: min ${minShare}  (gate ≥ 0.6)`);
console.log(`Bands (first run): ${JSON.stringify(bands)}`);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `scoring-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(
  out,
  JSON.stringify({ tolerance: TOLERANCE, within, repos: done.length, rows }, null, 2),
);
console.log(`Saved ${out}`);
