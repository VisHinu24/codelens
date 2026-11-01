/**
 * Detection accuracy on the labelled benchmark (Phase 2 exit gate: layout ≥ 95%).
 *
 *   npm run bench:detect                     → every repo in repos.json
 *   npm run bench:detect -- --only <id>      → one repo
 *   npm run bench:detect -- --repos <file>   → another list
 *
 * Repos are cloned (read-only, hardened git) into benchmark/workdir and reused on
 * later runs. Nothing from the repos is executed.
 */
import { cloneRepo, detectProject, loadTree } from '@codelens/analyzers';
import type { ProjectManifest } from '@codelens/shared';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BenchmarkFileSchema, type BenchmarkRepo } from './schema';

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    repos: { type: 'string', default: join(here, 'repos.json') },
    only: { type: 'string' },
    concurrency: { type: 'string', default: '4' },
  },
});

type Row = {
  id: string;
  expected: string;
  actual: string;
  layoutOk: boolean;
  pmExpected: string;
  pmActual: string;
  pmOk: boolean;
  reasons: string;
  error?: string;
};

async function materialize(repo: BenchmarkRepo) {
  const dir = join(here, 'workdir', repo.id);
  const src = join(dir, 'src');
  const metaPath = join(dir, 'meta.json');
  const want = repo.commit ?? 'HEAD';
  if (existsSync(metaPath)) {
    const meta = JSON.parse(await readFile(metaPath, 'utf8'));
    if (meta.url === repo.repoUrl && meta.want === want) return { src, commitSha: meta.commitSha };
  }
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const res = await cloneRepo({
    url: repo.repoUrl,
    dest: src,
    commitSha: repo.commit,
    depth: repo.commit ? undefined : 1,
  });
  await writeFile(metaPath, JSON.stringify({ url: repo.repoUrl, want, commitSha: res.commitSha }));
  return { src, commitSha: res.commitSha };
}

async function evaluate(repo: BenchmarkRepo): Promise<Row> {
  const base = { id: repo.id, expected: repo.layout, pmExpected: repo.packageManager };
  try {
    const { src, commitSha } = await materialize(repo);
    const manifest: ProjectManifest = await detectProject(await loadTree(src), {
      source: { type: 'url', repoUrl: repo.repoUrl, commitSha },
    });
    const actual = manifest.supported ? manifest.layout : 'unsupported';
    const pmActual = manifest.packageManager.name;
    return {
      ...base,
      actual,
      layoutOk: actual === repo.layout,
      pmActual,
      // Package manager only matters for projects we'll actually run.
      pmOk: repo.layout === 'unsupported' || pmActual === repo.packageManager,
      reasons: manifest.unsupportedReasons.join('; '),
    };
  } catch (e) {
    return {
      ...base,
      actual: 'CRASH',
      layoutOk: false,
      pmActual: '-',
      pmOk: false,
      reasons: '',
      error: (e as Error).message,
    };
  }
}

async function pool<T, R>(items: T[], size: number, fn: (t: T) => Promise<R>) {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

const file = BenchmarkFileSchema.parse(JSON.parse(await readFile(args.repos!, 'utf8')));
const repos = file.repos.filter((r) => !args.only || r.id === args.only);
if (repos.length === 0) {
  console.log(
    'No repos to check. Add labelled repos to benchmark/repos.json (see benchmark/README.md).',
  );
  process.exit(0);
}

const rows = await pool(repos, Number(args.concurrency), async (r) => {
  const row = await evaluate(r);
  const mark = row.layoutOk && row.pmOk ? 'ok  ' : 'MISS';
  console.log(
    `${mark} ${row.id.padEnd(34)} layout ${row.expected} → ${row.actual}` +
      (row.pmOk ? '' : `   pm ${row.pmExpected} → ${row.pmActual}`) +
      (row.error ? `   (${row.error})` : '') +
      (!row.layoutOk && row.reasons ? `   [${row.reasons}]` : ''),
  );
  return row;
});

const pct = (n: number) => `${((n / rows.length) * 100).toFixed(1)}%`;
const layoutOk = rows.filter((r) => r.layoutOk).length;
const pmOk = rows.filter((r) => r.pmOk).length;
const crashes = rows.filter((r) => r.error).length;
console.log(
  `\nLayout correct:          ${layoutOk}/${rows.length} (${pct(layoutOk)})   exit gate ≥ 95%`,
);
console.log(`Package manager correct: ${pmOk}/${rows.length} (${pct(pmOk)})`);
console.log(`Crashes:                 ${crashes}`);

await mkdir(join(here, 'results'), { recursive: true });
const out = join(here, 'results', `detect-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
process.exitCode = layoutOk / rows.length >= 0.95 && crashes === 0 ? 0 : 1;
