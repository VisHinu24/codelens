/**
 * Phase 3 exit gate.
 *
 *   npm run bench:static                 → static analysis on every supported repo: timing + counts,
 *                                          and route accuracy for repos with a hand-checked list
 *   npm run bench:static -- --only <id>  → one repo, printing its extracted routes
 *   npm run bench:static -- --no-audit   → skip npm audit (offline)
 *
 * Hand-checked routes live in benchmark/routes/<id>.json: { "routes": ["GET /api/users/:id", ...] }.
 * Param names don't matter (`:id` and `:userId` compare equal).
 */
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchDir, materialize, pool } from './clone';
import { BenchmarkFileSchema } from './schema';

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    'no-audit': { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '3' },
  },
});

const GATE_MS = 3 * 60 * 1000;
const GATE_ACCURACY = 0.95;

const norm = (route: string) => {
  const [method, path = ''] = route.trim().split(/\s+/);
  const p = `/${path
    .split('/')
    .filter(Boolean)
    .map((s) => (s.startsWith(':') ? ':' : s.replace(/\?$/, '')))
    .join('/')}`;
  return `${method!.toUpperCase()} ${p}`;
};

type Row = {
  id: string;
  ms: number;
  routes: number;
  models: number;
  pages: number;
  apiCalls: number;
  matched: number;
  findings: number;
  audit: string;
  check?: { expected: number; tp: number; fp: string[]; fn: string[] };
  error?: string;
};

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
const repos = file.repos.filter(
  (r) => r.layout !== 'unsupported' && (!args.only || r.id === args.only),
);

const rows = await pool(repos, Number(args.concurrency), async (repo): Promise<Row> => {
  try {
    const { src, commitSha } = await materialize(repo);
    const t0 = Date.now();
    const tree = await loadTree(src);
    const manifest = await detectProject(tree, {
      source: { type: 'url', repoUrl: repo.repoUrl, commitSha },
    });
    const res = await analyzeProject(tree, manifest, { projectDir: src, audit: !args['no-audit'] });
    const ms = Date.now() - t0;
    const m = res.manifest;
    const row: Row = {
      id: repo.id,
      ms,
      routes: m.routes.length,
      models: m.models.length,
      pages: m.pages.length,
      apiCalls: m.apiCalls.length,
      matched: m.apiCalls.filter((c) => c.routeId).length,
      findings: res.findings.length,
      audit: res.report.audit.status,
    };
    if (args.only) {
      for (const r of m.routes)
        console.log(
          `   ${r.method.padEnd(6)} ${r.path}${r.mounted ? '' : '   (unmounted)'}   [${r.middleware.join(', ')}]  ${r.declaredAt.file}:${r.declaredAt.line}`,
        );
      for (const u of res.report.unresolvedMounts)
        console.log(`   unresolved mount: ${u.target} at ${u.file}:${u.line}`);
    }
    const expectedPath = join(benchDir, 'routes', `${repo.id}.json`);
    if (existsSync(expectedPath)) {
      const expected = new Set<string>(
        (JSON.parse(await readFile(expectedPath, 'utf8')).routes as string[]).map(norm),
      );
      const actual = new Set(m.routes.map((r) => norm(`${r.method} ${r.path}`)));
      row.check = {
        expected: expected.size,
        tp: [...actual].filter((r) => expected.has(r)).length,
        fp: [...actual].filter((r) => !expected.has(r)),
        fn: [...expected].filter((r) => !actual.has(r)),
      };
    }
    return row;
  } catch (e) {
    return {
      id: repo.id,
      ms: 0,
      routes: 0,
      models: 0,
      pages: 0,
      apiCalls: 0,
      matched: 0,
      findings: 0,
      audit: '-',
      error: (e as Error).message,
    };
  }
});

for (const r of rows) {
  const check = r.check
    ? `  routes ✓ ${r.check.tp}/${r.check.expected}${r.check.fp.length ? `  extra: ${r.check.fp.join(', ')}` : ''}${r.check.fn.length ? `  missed: ${r.check.fn.join(', ')}` : ''}`
    : '';
  console.log(
    `${r.error ? 'ERR ' : r.ms > GATE_MS ? 'SLOW' : 'ok  '} ${r.id.padEnd(46)} ${String(r.ms).padStart(6)} ms  routes ${String(r.routes).padStart(3)}  models ${String(r.models).padStart(2)}  pages ${String(r.pages).padStart(2)}  calls ${r.matched}/${r.apiCalls}  findings ${r.findings}  audit ${r.audit}${check}${r.error ? `  (${r.error})` : ''}`,
  );
}

const ok = rows.filter((r) => !r.error);
const times = ok.map((r) => r.ms).sort((a, b) => a - b);
const pct = (p: number) => times[Math.min(times.length - 1, Math.floor(p * times.length))] ?? 0;
console.log(
  `\nRepos analysed: ${ok.length}/${rows.length}   time p50 ${pct(0.5)} ms   p95 ${pct(0.95)} ms   max ${times.at(-1) ?? 0} ms   (gate ≤ ${GATE_MS} ms each)`,
);

const checked = rows.filter((r) => r.check);
let precision = 1;
let recall = 1;
if (checked.length) {
  const tp = checked.reduce((n, r) => n + r.check!.tp, 0);
  const fp = checked.reduce((n, r) => n + r.check!.fp.length, 0);
  const fn = checked.reduce((n, r) => n + r.check!.fn.length, 0);
  precision = tp / (tp + fp || 1);
  recall = tp / (tp + fn || 1);
  console.log(
    `Hand-checked repos: ${checked.length}   routes expected ${tp + fn}   found ${tp + fp}   precision ${(precision * 100).toFixed(1)}%   recall ${(recall * 100).toFixed(1)}%   (gate ≥ ${GATE_ACCURACY * 100}% each)`,
  );
}

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `static-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
const slow = ok.some((r) => r.ms > GATE_MS);
process.exitCode =
  !slow && ok.length === rows.length && precision >= GATE_ACCURACY && recall >= GATE_ACCURACY
    ? 0
    : 1;
