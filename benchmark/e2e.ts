/**
 * Phase 14 zero-config check, end to end: for a sample of benchmark repos, paste only the URL
 * into the running API (as the New evaluation page does), wait for the worker, then fetch the
 * evaluator report and print it as a PDF. Every submission goes into one cohort so the cohort
 * table and CSV can be checked afterwards with `npm run bench:report`.
 *
 * Needs the API and worker running (see .github/workflows/bench-e2e.yml).
 *
 *   npm run bench:e2e -- --limit 12 --unsupported 2
 *   npm run bench:e2e -- --only <id>
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import type { EvaluationView, ReportView } from '@codelens/shared';
import { benchDir } from './clone';
import { BenchmarkFileSchema } from './schema';

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    /** Any repository, instead of picking from repos.json (used by remote evaluations). */
    url: { type: 'string' },
    limit: { type: 'string', default: '12' },
    unsupported: { type: 'string', default: '2' },
    api: { type: 'string', default: process.env.API_URL ?? 'http://127.0.0.1:4000' },
    /** Stop waiting after this many minutes overall, so the CI job ends with results. */
    deadline: { type: 'string', default: '300' },
    /** Per evaluation, from submission. */
    timeout: { type: 'string', default: '45' },
  },
});

const API = args.api!.replace(/\/$/, '');
const deadlineAt = Date.now() + Number(args.deadline) * 60_000;
const perEvalMs = Number(args.timeout) * 60_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Session cookie from the development login (the benchmark runs outside production). */
let cookie = '';

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(body ? { 'content-type': 'application/json' } : {}),
      ...(cookie ? { cookie } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

/** Same default the New evaluation page uses when the name field is left empty. */
const submitterFor = (url: string) =>
  new URL(url).pathname.split('/').filter(Boolean).slice(0, 2).join('/') || 'Submission';

/** An even spread over the list, so one run doesn't only test the first repos. */
function spread<T>(items: T[], n: number): T[] {
  if (n >= items.length) return items;
  const step = items.length / n;
  return Array.from({ length: n }, (_, i) => items[Math.floor(i * step)]!);
}

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
type Target = { id: string; repoUrl: string; layout: string };
const repos: Target[] = args.url
  ? [
      {
        id: submitterFor(args.url)
          .replace(/[^a-z0-9]+/gi, '-')
          .toLowerCase(),
        repoUrl: args.url,
        layout: 'not labelled',
      },
    ]
  : args.only
    ? file.repos.filter((r) => r.id === args.only)
    : [
        ...spread(
          file.repos.filter((r) => r.layout !== 'unsupported'),
          Number(args.limit),
        ),
        ...spread(
          file.repos.filter((r) => r.layout === 'unsupported'),
          Number(args.unsupported),
        ),
      ];
if (!repos.length) throw new Error('No repos selected');

type Row = {
  id: string;
  repoUrl: string;
  layout: string;
  evaluationId: string | null;
  status: string;
  runResult: string | null;
  total: number | null;
  band: string | null;
  headline: string | null;
  failedStage: string | null;
  minutes: number | null;
  report: boolean;
  pdf: string;
  error?: string;
};

// A single remote evaluation is imported elsewhere on its own, so it gets no cohort.
// Every route needs a session: sign in as the seeded admin.
{
  const res = await fetch(`${API}/auth/dev-login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: process.env.BENCH_USER ?? 'admin@codelens.local' }),
  });
  if (res.status !== 204) throw new Error(`Development login failed (${res.status})`);
  cookie = (res.headers.get('set-cookie') ?? '').split(';')[0]!;
}

const cohort = args.url
  ? null
  : await call<{ id: string }>('POST', '/cohorts', {
      name: `Benchmark ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`,
    });
console.log(
  `Submitting ${repos.length} repos by URL only${cohort ? ` into cohort ${cohort.id}` : ''}\n`,
);

// Submit everything up front; the worker's queue decides the order.
const rows: Row[] = [];
for (const repo of repos) {
  const row: Row = {
    id: repo.id,
    repoUrl: repo.repoUrl,
    layout: repo.layout,
    evaluationId: null,
    status: 'not_submitted',
    runResult: null,
    total: null,
    band: null,
    headline: null,
    failedStage: null,
    minutes: null,
    report: false,
    pdf: 'none',
  };
  try {
    const created = await call<{ id: string }>('POST', '/evaluations', {
      repoUrl: repo.repoUrl,
      submitterName: submitterFor(repo.repoUrl),
      ...(cohort ? { cohortId: cohort.id } : {}),
    });
    row.evaluationId = created.id;
    row.status = 'queued';
  } catch (e) {
    row.error = (e as Error).message;
  }
  rows.push(row);
}

const submittedAt = Date.now();
const finished = (s: string) => ['completed', 'failed', 'cancelled'].includes(s);
for (;;) {
  const open = rows.filter((r) => r.evaluationId && !finished(r.status) && r.status !== 'timeout');
  if (!open.length) break;
  for (const row of open) {
    const view = await call<EvaluationView>('GET', `/evaluations/${row.evaluationId}`).catch(
      () => null,
    );
    if (!view) continue;
    if (view.status !== row.status) {
      console.log(`${view.status.padEnd(10)} ${row.id}${view.stage ? ` (${view.stage})` : ''}`);
    }
    row.status = view.status;
    row.runResult = view.runResult;
    row.failedStage = view.stages.find((s) => s.state === 'failed')?.name ?? null;
    if (finished(view.status)) {
      row.minutes = view.durationMs !== null ? Math.round(view.durationMs / 6000) / 10 : null;
    } else if (
      Date.now() > deadlineAt ||
      (view.startedAt && Date.now() - Date.parse(view.startedAt) > perEvalMs)
    ) {
      row.status = 'timeout';
      console.log(`timeout    ${row.id}`);
    }
  }
  await sleep(10_000);
}
console.log(`\nAll finished in ${Math.round((Date.now() - submittedAt) / 60_000)} min\n`);

// Report and PDF for each evaluation that got far enough to have one.
for (const row of rows) {
  if (!row.evaluationId) continue;
  try {
    const report = await call<ReportView>('GET', `/evaluations/${row.evaluationId}/report`);
    row.report = Boolean(report.verdict.headline);
    row.total = report.verdict.total;
    row.band = report.verdict.band;
    row.headline = report.verdict.headline;
  } catch (e) {
    row.error = (e as Error).message;
    continue;
  }
  try {
    await call('POST', `/evaluations/${row.evaluationId}/report/pdf`);
    const pdfDeadline = Date.now() + 3 * 60_000;
    for (;;) {
      const pdf = await call<{ status: string; error: string | null }>(
        'GET',
        `/evaluations/${row.evaluationId}/report/pdf`,
      );
      row.pdf = pdf.error ? `${pdf.status}: ${pdf.error}` : pdf.status;
      if (pdf.status === 'completed' || pdf.status === 'failed' || Date.now() > pdfDeadline) break;
      await sleep(3_000);
    }
  } catch (e) {
    row.pdf = `error: ${(e as Error).message.slice(0, 120)}`;
  }
}

const zeroConfig = rows.filter((r) => r.status === 'completed' && r.report);
const ran = rows.filter((r) => r.runResult === 'running' || r.runResult === 'partially_running');
const pdfs = rows.filter((r) => r.pdf === 'completed');
const lines = [
  `## Phase 14 end-to-end (${rows.length} repos, URL only)`,
  '',
  `- **Zero-config reports:** ${zeroConfig.length}/${rows.length} completed with a report`,
  `- **Projects that ran:** ${ran.length}/${rows.length} (running or partially running)`,
  `- **PDFs printed:** ${pdfs.length}/${rows.filter((r) => r.report).length}`,
  '',
  '| Repo | Layout | Status | Ran | Total | Band | Minutes | PDF | Note |',
  '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ...rows.map(
    (r) =>
      `| ${r.id} | ${r.layout} | ${r.status} | ${r.runResult ?? '–'} | ${r.total ?? '–'} | ${
        r.band ?? '–'
      } | ${r.minutes ?? '–'} | ${r.pdf} | ${(r.error ?? (r.failedStage ? `failed at ${r.failedStage}` : (r.headline ?? ''))).replace(/\|/g, '/').slice(0, 120)} |`,
  ),
];
const summary = lines.join('\n');
console.log(summary);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(benchDir, 'results', `e2e-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
await writeFile(out, JSON.stringify({ cohortId: cohort?.id ?? null, rows }, null, 2));
console.log(`\nSaved ${out}`);
if (process.env.GITHUB_STEP_SUMMARY)
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);

// The gate: every supported repo, submitted by URL alone, ends with a report.
const supportedMissing = rows.filter((r) => r.layout !== 'unsupported' && !zeroConfig.includes(r));
process.exitCode = supportedMissing.length ? 1 : 0;
