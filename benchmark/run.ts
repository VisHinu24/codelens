/**
 * Benchmark runner.
 *
 *   npm run bench                              → validate repos.json, print coverage and the ≥50 gate
 *   npm run bench -- --results <file.jsonl>    → also report auto-run rate for one pipeline build
 *   npm run bench -- --json                    → machine-readable output (for CI / dashboards)
 *
 * Producing the results file (running each repo through the pipeline) needs Phases 1–7;
 * until then this validates and tracks the labelled set.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { BenchmarkFileSchema, BenchmarkResultSchema } from './schema';
import { coverage, EXIT_GATE_LABELLED, runRates, TARGET_REPOS } from './stats';

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
  options: {
    repos: { type: 'string', default: join(here, 'repos.json') },
    results: { type: 'string' },
    json: { type: 'boolean', default: false },
  },
});

const parsed = BenchmarkFileSchema.safeParse(JSON.parse(readFileSync(args.repos!, 'utf8')));
if (!parsed.success) {
  console.error('repos.json is invalid:');
  for (const issue of parsed.error.issues)
    console.error(`  - ${issue.path.join('.')}: ${issue.message}`);
  process.exit(1);
}
const repos = parsed.data.repos;
const cov = coverage(repos);

let rates: ReturnType<typeof runRates> | undefined;
if (args.results) {
  const results = readFileSync(args.results, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line, i) => {
      const r = BenchmarkResultSchema.safeParse(JSON.parse(line));
      if (!r.success) throw new Error(`results line ${i + 1}: ${r.error.message}`);
      return r.data;
    });
  rates = runRates(repos, results);
}

if (args.json) {
  console.log(JSON.stringify({ coverage: cov, rates }, null, 2));
} else {
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;
  console.log(
    `Labelled repos: ${cov.total} / ${TARGET_REPOS} target (exit gate: ${EXIT_GATE_LABELLED})`,
  );
  console.log(`  by layout:          ${JSON.stringify(cov.byLayout)}`);
  console.log(`  by package manager: ${JSON.stringify(cov.byPackageManager)}`);
  console.log(`  by origin:          ${JSON.stringify(cov.byOrigin)}`);
  console.log(`  expected to run:    ${cov.expectedToRun}`);
  if (cov.missingLayouts.length)
    console.log(`  MISSING layouts:          ${cov.missingLayouts.join(', ')}`);
  if (cov.missingPackageManagers.length)
    console.log(`  MISSING package managers: ${cov.missingPackageManagers.join(', ')}`);
  if (rates) {
    console.log(`\nRun results: ${rates.evaluated} evaluated, ${rates.missingResults} missing`);
    console.log(`  auto-run rate:     ${pct(rates.autoRunRate)}   (V1 target ≥ 70%)`);
    console.log(`  assisted run rate: ${pct(rates.assistedRunRate)}   (V1 target ≥ 85%)`);
  }
  console.log(
    `\nPhase 0 gate (≥ ${EXIT_GATE_LABELLED} labelled): ${cov.gatePassed ? 'PASS' : 'NOT YET'}`,
  );
}
