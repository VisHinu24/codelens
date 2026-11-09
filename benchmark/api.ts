/**
 * Phase 8 exit gate: every extracted route has a result (pass / fail / not executed + reason)
 * with request/response evidence. Installs and runs each supported benchmark repo (as in
 * Phase 7), then tests its API in the same sandbox, with no human input and no .env.
 *
 *   npm run bench:api                       # all supported repos
 *   npm run bench:api -- --only <id>        # one repo, with per-route detail
 *   npm run bench:api -- --limit 5 | --from <id> | --concurrency 2
 *
 * A repo meets the gate when its results cover exactly its extracted routes, every executed
 * route cites at least one request with its response, and every other route has a reason.
 * Traces per repo: benchmark/workdir/api-traces/<id>.jsonl.
 */
import { apiNotExecuted, runProject, type ApiResult } from '@codelens/runtime';
import { removeVolume, sandboxConfigFromEnv } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchDir, pool } from './clone';
import { analyzeRepo, installRepo } from './prepare';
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
const config = sandboxConfigFromEnv();
const traceDir = join(benchDir, 'workdir', 'api-traces');
await mkdir(traceDir, { recursive: true });

type Row = {
  id: string;
  layout: string;
  installed: boolean;
  runStatus: string | null;
  executed: boolean;
  reason?: string;
  routes: number;
  /** Gate checks. */
  covered: boolean;
  missingEvidence: string[];
  pass: number;
  fail: number;
  notExecuted: number;
  requests: number;
  auth: ApiResult['auth'] | null;
  issues: Record<string, number>;
  notExecutedReasons: Record<string, number>;
  failReasons: Record<string, number>;
  restarts: number;
  notes: string[];
  p50Ms: number | null;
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
  `API testing ${repos.length} repos with no .env (runtime: ${config.runtime ?? 'default'}, concurrency ${args.concurrency})\n`,
);

/** Groups free-text reasons into a short bucket for the summary. */
const bucket = (reason: string) =>
  reason
    .replace(/\(\d{3}[^)]*\)/g, '(xxx)')
    .replace(/: .*/, '')
    .replace(/[A-Z]+ \/[^\s]*/g, '<route>')
    .slice(0, 80);

function check(api: ApiResult, manifest: ProjectManifest) {
  const ids = manifest.routes.map((r) => r.id).sort();
  const got = api.routes.map((r) => r.routeId).sort();
  const covered = ids.length === got.length && ids.every((id, i) => id === got[i]);
  const missingEvidence: string[] = [];
  for (const r of api.routes) {
    const name = `${r.method} ${r.path}`;
    if (r.status === 'not_executed') {
      if (!r.reason.trim()) missingEvidence.push(`${name}: not executed without a reason`);
      continue;
    }
    const withResponse = r.cases.filter((c) => {
      const t = api.traces[c.trace];
      return t && t.request.url && t.response && ('status' in t.response || 'error' in t.response);
    });
    if (!withResponse.length)
      missingEvidence.push(`${name}: ${r.status} without a request/response`);
    if (r.status === 'fail' && !r.reason.trim())
      missingEvidence.push(`${name}: fail without a reason`);
  }
  return { covered, missingEvidence };
}

function row(
  repo: { id: string; layout: string },
  api: ApiResult,
  manifest: ProjectManifest,
  extra: Partial<Row> & { ms: number },
): Row {
  const issues: Record<string, number> = {};
  for (const r of api.routes) for (const i of r.issues) issues[i.kind] = (issues[i.kind] ?? 0) + 1;
  const tally = (status: string) => {
    const out: Record<string, number> = {};
    for (const r of api.routes.filter((x) => x.status === status))
      out[bucket(r.reason)] = (out[bucket(r.reason)] ?? 0) + 1;
    return out;
  };
  return {
    id: repo.id,
    layout: repo.layout,
    installed: false,
    runStatus: null,
    executed: api.executed,
    ...(api.reason ? { reason: api.reason } : {}),
    routes: api.routes.length,
    ...check(api, manifest),
    pass: api.summary.pass,
    fail: api.summary.fail,
    notExecuted: api.summary.notExecuted,
    requests: api.summary.requests,
    auth: api.executed ? api.auth : null,
    issues,
    notExecutedReasons: tally('not_executed'),
    failReasons: tally('fail'),
    restarts: api.restarts.length,
    notes: api.notes,
    p50Ms: api.summary.p50Ms,
    ...extra,
  };
}

async function attempt(repo: (typeof repos)[number]): Promise<Row> {
  const t0 = Date.now();
  const evaluationId = `api${repo.id.replace(/[^a-z0-9]/g, '').slice(0, 30)}`;
  const volumeName = `codelens-bench-api-${repo.id.slice(0, 36)}`;
  let volume: string | null = null;
  let manifest: ProjectManifest | null = null;
  let read: ((f: string) => Promise<string | null>) | null = null;
  try {
    const project = await analyzeRepo(repo);
    const { tree } = project;
    read = (f) => tree.read(f);
    manifest = project.manifest;
    const install = await installRepo(project, { config, evaluationId, volumeName });
    volume = install.volume;
    if (!install.ok || !install.volume) {
      const api = await apiNotExecuted(
        manifest,
        read,
        `Dependencies could not be installed (${install.failure?.category ?? 'unknown'}).`,
      );
      const r = row(repo, api, manifest, { ms: Date.now() - t0 });
      print(r);
      return r;
    }
    const run = await runProject({
      evaluationId,
      manifest,
      read,
      files: tree.files,
      config,
      volume: install.volume,
      node: install.node,
    });
    const api = run.api!;
    await writeFile(
      join(traceDir, `${repo.id}.jsonl`),
      api.traces.map((t) => `${JSON.stringify(t)}\n`).join(''),
    );
    const r = row(repo, api, manifest, {
      installed: true,
      runStatus: run.status,
      ms: Date.now() - t0,
    });
    if (args.only) {
      console.log(
        `   run: ${run.status} (tier ${run.boot.tier})  auth: ${JSON.stringify(api.auth)}`,
      );
      for (const n of api.notes) console.log(`   note: ${n}`);
      for (const x of api.routes)
        console.log(
          `   ${x.status.padEnd(12)} ${`${x.method} ${x.path}`.padEnd(48)} ${x.cases.map((c) => `${c.kind}:${c.status ?? 'x'}`).join(' ')}  ${x.reason.slice(0, 120)}`,
        );
    }
    print(r);
    return r;
  } catch (e) {
    const msg = (e as Error).message;
    console.log(`ERR     ${repo.id.padEnd(46)} ${msg.slice(0, 200)}`);
    if (args.only) console.log((e as Error).stack);
    // Even then every route gets a result.
    if (manifest && read) {
      const api = await apiNotExecuted(
        manifest,
        read,
        `The evaluation failed: ${msg.slice(0, 200)}`,
      );
      return row(repo, api, manifest, { ms: Date.now() - t0, error: msg });
    }
    return {
      ...row(repo, emptyApi(), { routes: [] } as unknown as ProjectManifest, {
        ms: Date.now() - t0,
      }),
      covered: false,
      error: msg,
    };
  } finally {
    await removeVolume(config, volume ?? `${volumeName}-n20`).catch(() => {});
  }
}

function emptyApi(): ApiResult {
  return {
    executed: false,
    baseUrl: null,
    tier: null,
    auth: { register: null, login: null, tokenFrom: null, promoted: null },
    routes: [],
    traces: [],
    restarts: [],
    notes: [],
    summary: { routes: 0, pass: 0, fail: 0, notExecuted: 0, requests: 0, issues: {}, p50Ms: null },
    durationMs: 0,
  };
}

function print(r: Row) {
  const gate = r.covered && !r.missingEvidence.length ? 'OK  ' : 'MISS';
  const auth = r.auth ? (r.auth.tokenFrom ? `auth:${r.auth.tokenFrom}` : 'auth:none') : 'auth:-';
  const issues = Object.entries(r.issues)
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');
  console.log(
    `${gate}    ${r.id.padEnd(46)} ${String(Math.round(r.ms / 1000)).padStart(4)}s  routes ${String(r.routes).padStart(3)}  pass ${String(r.pass).padStart(3)} fail ${String(r.fail).padStart(3)} n/e ${String(r.notExecuted).padStart(3)}  req ${String(r.requests).padStart(4)}  ${auth}  ${r.executed ? '' : `(${(r.reason ?? '').slice(0, 70)}) `}${issues}`,
  );
  for (const m of r.missingEvidence.slice(0, 5)) console.log(`        missing: ${m}`);
}

const rows = await pool(repos, Number(args.concurrency), async (repo): Promise<Row> => {
  if (!(await waitForUplink(config))) {
    const r = {
      ...row(repo, emptyApi(), { routes: [] } as unknown as ProjectManifest, { ms: 0 }),
      covered: false,
      error: 'npm proxy had no internet',
    };
    print(r);
    return r;
  }
  const first = await attempt(repo);
  if (first.installed || (await proxyOnline(config))) return first;
  console.log(`     (connection dropped during ${repo.id}; retrying it)`);
  await waitForUplink(config);
  return attempt(repo);
});

const sum = (f: (r: Row) => number) => rows.reduce((n, r) => n + f(r), 0);
const merge = (f: (r: Row) => Record<string, number>) => {
  const out: Record<string, number> = {};
  for (const r of rows) for (const [k, v] of Object.entries(f(r))) out[k] = (out[k] ?? 0) + v;
  return Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1]));
};
const meets = rows.filter((r) => r.covered && !r.missingEvidence.length).length;
const routes = sum((r) => r.routes);
const pct = (n: number, d: number) => (d ? ((n / d) * 100).toFixed(1) : '0');
const executedRepos = rows.filter((r) => r.executed);
const withProtected = executedRepos.filter((r) => r.auth && (r.auth.register || r.auth.login));
const times = rows.map((r) => r.ms).sort((a, b) => a - b);

console.log(
  `\nGate (every route has a result with evidence): ${meets}/${rows.length} repos   gate = all`,
);
console.log(
  `Routes: ${routes}  pass ${sum((r) => r.pass)} (${pct(
    sum((r) => r.pass),
    routes,
  )}%)  fail ${sum((r) => r.fail)} (${pct(
    sum((r) => r.fail),
    routes,
  )}%)  not executed ${sum((r) => r.notExecuted)} (${pct(
    sum((r) => r.notExecuted),
    routes,
  )}%)`,
);
console.log(
  `Requests sent: ${sum((r) => r.requests)}   repos tested live: ${executedRepos.length}/${rows.length}`,
);
console.log(
  `Auth flow: token obtained in ${withProtected.filter((r) => r.auth?.tokenFrom).length}/${withProtected.length} repos with a register/login route`,
);
console.log(`Issues: ${JSON.stringify(merge((r) => r.issues))}`);
console.log(`Not executed, why: ${JSON.stringify(merge((r) => r.notExecutedReasons))}`);
console.log(`Fail, why: ${JSON.stringify(merge((r) => r.failReasons))}`);
console.log(`Server restarts after a crash: ${sum((r) => r.restarts)}`);
console.log(
  `Time per repo (install + run + API): p50 ${Math.round((times[Math.floor(times.length / 2)] ?? 0) / 1000)}s  max ${Math.round((times.at(-1) ?? 0) / 1000)}s`,
);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(benchDir, 'results', `api-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
process.exitCode = meets === rows.length ? 0 : 1;
