/**
 * Phase 11 (M7) benchmark.
 *
 *   npm run bench:review                  → risk-file picks and tutorial similarity for every repo,
 *                                           plus copy detection on altered copies of each tutorial
 *   npm run bench:review -- --only <id>   → one repo in detail
 *   npm run bench:review -- --live 5      → also the AI checklist review of 5 repos
 *
 * Copy detection: each tutorial in the reference set is copied three ways and compared with the
 * set (its own entry included): `cosmetic` (comments removed, every string changed, blank lines
 * added), `renamed` (cosmetic + its 15 most used names renamed), `half` (cosmetic, every other
 * file only). A copy is detected when its source tutorial is the top match above the threshold.
 */
import {
  aiConfigFromEnv,
  createAiRun,
  fileCache,
  lineCountsOf,
  providerFromConfig,
  type RunUsage,
} from '@codelens/ai';
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import {
  compareToReferences,
  loadReferenceSet,
  projectFingerprints,
  reasonText,
  runReview,
  type ReviewInput,
} from '@codelens/review';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { benchDir, materialize, pool } from './clone';
import { BenchmarkFileSchema } from './schema';

const { values: args } = parseArgs({
  options: {
    only: { type: 'string' },
    live: { type: 'string', default: '0' },
    concurrency: { type: 'string', default: '3' },
  },
});

const refs = await loadReferenceSet();
if (!refs) throw new Error('No reference set: run `npm run review:references` first');

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
const repos = file.repos.filter(
  (r) => r.layout !== 'unsupported' && (!args.only || r.id === args.only),
);

type Loaded = {
  repo: (typeof repos)[number];
  commit: string;
  input: ReviewInput;
  files: Array<{ file: string; text: string }>;
};

async function load(repo: (typeof repos)[number]): Promise<Loaded> {
  const { src, commitSha } = await materialize(repo);
  const tree = await loadTree(src);
  const detected = await detectProject(tree, {
    source: { type: 'url', repoUrl: repo.repoUrl, commitSha },
  });
  const res = await analyzeProject(tree, detected, {
    projectDir: src,
    eslint: false,
    audit: false,
  });
  const files: Array<{ file: string; text: string }> = [];
  for (const f of tree.files) {
    const text = await tree.read(f);
    if (text !== null) files.push({ file: f, text });
  }
  const texts = new Map(files.map((f) => [f.file, f.text]));
  return {
    repo,
    commit: commitSha,
    files,
    input: {
      manifest: res.manifest,
      functions: res.functions,
      importGraph: res.importGraph,
      lineCounts: await lineCountsOf(tree),
      fileText: (f) => texts.get(f),
      staticFindings: res.findings,
      staticEvidence: res.evidence.map((e) => ({
        id: e.id,
        kind: e.kind,
        ...(e.kind === 'file' ? { ref: e.ref } : {}),
      })),
    },
  };
}

// --- Altered copies for the detection test.
const KEYWORDS = new Set(
  'const let var function return if else for while do switch case break continue new this class extends super import export from default async await try catch finally throw typeof instanceof in of null undefined true false require module exports'.split(
    ' ',
  ),
);
const cosmetic = (text: string, i: number) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/[^\n]*/g, '$1')
    .replace(/'([^'\\\n]|\\.)*'/g, `'copy${i}'`)
    .replace(/"([^"\\\n]|\\.)*"/g, `"copy${i}"`)
    .replace(/\n/g, '\n\n');
function renamed(files: Array<{ file: string; text: string }>) {
  const freq = new Map<string, number>();
  for (const f of files)
    for (const m of f.text.matchAll(/\b[A-Za-z_]\w{3,}\b/g))
      if (!KEYWORDS.has(m[0])) freq.set(m[0], (freq.get(m[0]) ?? 0) + 1);
  const top = [...freq.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 15)
    .map(([n]) => n);
  return files.map((f) => ({
    file: f.file,
    text: top.reduce((t, n, i) => t.replace(new RegExp(`\\b${n}\\b`, 'g'), `renamed${i}X`), f.text),
  }));
}

type Row = {
  id: string;
  origin: string;
  riskFiles: Array<{ file: string; reasons: string[] }>;
  hasAuthPick: boolean;
  authFiles: number;
  similarity: {
    top: string | null;
    topSimilarity: number;
    matches: Array<{ name: string; similarity: number }>;
  };
  copies?: Record<string, { detected: boolean; top: string | null; similarity: number }>;
  live?: {
    usage: RunUsage;
    files: number;
    kept: number;
    rejected: Record<string, number>;
    bySeverity: Record<string, number>;
    byCheck: Record<string, number>;
    status: string;
  };
  error?: string;
};

const loaded = await pool(repos, Number(args.concurrency), async (repo) => {
  try {
    return await load(repo);
  } catch (err) {
    return { repo, error: String(err).slice(0, 200) };
  }
});

const AUTH = /\b(jsonwebtoken|bcrypt(js)?|passport)\b/;
const rows: Row[] = [];
for (const l of loaded) {
  if ('error' in l) {
    rows.push({ id: l.repo.id, origin: l.repo.origin, error: l.error } as Row);
    continue;
  }
  const r = await runReview(l.input, { references: refs, repoUrl: l.repo.repoUrl });
  const sim = 'skipped' in r.similarity ? null : r.similarity;
  const row: Row = {
    id: l.repo.id,
    origin: l.repo.origin,
    riskFiles: r.riskFiles.map((f) => ({ file: f.file, reasons: f.reasons.map(reasonText) })),
    hasAuthPick: r.riskFiles.some((f) => f.reasons.some((x) => x.kind === 'auth')),
    authFiles: l.files.filter((f) => /\.(c|m)?(j|t)sx?$/.test(f.file) && AUTH.test(f.text)).length,
    similarity: {
      top: sim?.closest?.name ?? null,
      topSimilarity: sim?.closest?.similarity ?? 0,
      matches: (sim?.matches ?? []).map((m) => ({ name: m.name, similarity: m.similarity })),
    },
  };
  // Detection test: only for repos that are in the reference set.
  if (refs.references.some((x) => x.id === l.repo.id)) {
    const base = l.files.filter((f) => /\.(c|m)?(j|t)sx?$/.test(f.file));
    const variants: Record<string, Array<{ file: string; text: string }>> = {
      cosmetic: base.map((f, i) => ({ file: `copy/${f.file}`, text: cosmetic(f.text, i) })),
      renamed: renamed(base).map((f, i) => ({ file: `copy/${f.file}`, text: cosmetic(f.text, i) })),
      half: base
        .filter((_, i) => i % 2 === 0)
        .map((f, i) => ({ file: `copy/${f.file}`, text: cosmetic(f.text, i) })),
    };
    const name = l.repo.repoUrl.replace(/^https?:\/\/github\.com\//, '');
    row.copies = {};
    for (const [k, files] of Object.entries(variants)) {
      const res = compareToReferences(projectFingerprints(files), refs);
      const top = res.matches[0];
      row.copies[k] = {
        detected: top?.name === name,
        top: top?.name ?? null,
        similarity: top?.similarity ?? 0,
      };
    }
  }
  rows.push(row);
  if (args.only) {
    console.log(`\n# ${l.repo.id}`);
    for (const f of r.riskFiles)
      console.log(`  ${f.file.padEnd(60)} ${f.reasons.map(reasonText).join(', ')}`);
    console.log(
      `  closest tutorial: ${row.similarity.top} ${(row.similarity.topSimilarity * 100).toFixed(1)}%`,
    );
    if (row.copies) console.log('  copies:', JSON.stringify(row.copies));
  }
}

// Live AI review.
const liveCount = Number(args.live);
if (liveCount > 0) {
  const config = aiConfigFromEnv(process.env);
  if (config.provider === 'none') throw new Error(`--live: ${config.reason}`);
  const provider = providerFromConfig(config);
  const cache = fileCache(join(benchDir, 'workdir', 'ai-cache'));
  const targets = loaded
    .filter((l): l is Loaded => !('error' in l) && l.input.manifest.routes.length > 0)
    .slice(0, liveCount);
  const outDir = join(benchDir, 'workdir', 'review');
  await mkdir(outDir, { recursive: true });
  for (const l of targets) {
    const run = createAiRun({
      provider,
      models: config.models,
      commit: l.commit,
      cache,
      runInputBudget: config.runInputBudget,
      maxInputPerCall: config.maxInputPerCall,
    });
    const r = await runReview(l.input, {
      ai: { run, maxInputPerCall: config.maxInputPerCall },
      references: refs,
      repoUrl: l.repo.repoUrl,
    });
    await writeFile(join(outDir, `${l.repo.id}.json`), JSON.stringify(r, null, 2));
    const files = r.review.status === 'skipped' ? [] : r.review.files;
    const rejected: Record<string, number> = {};
    const bySeverity: Record<string, number> = {};
    const byCheck: Record<string, number> = {};
    for (const f of files) {
      for (const x of f.rejected) rejected[x.reason] = (rejected[x.reason] ?? 0) + 1;
      if (f.parseError) rejected.not_json = (rejected.not_json ?? 0) + 1;
      for (const x of f.findings) {
        bySeverity[x.severity] = (bySeverity[x.severity] ?? 0) + 1;
        byCheck[x.check] = (byCheck[x.check] ?? 0) + 1;
      }
    }
    const row = rows.find((x) => x.id === l.repo.id)!;
    row.live = {
      usage: run.usage(),
      files: files.length,
      kept: files.reduce((n, f) => n + f.findings.length, 0),
      rejected,
      bySeverity,
      byCheck,
      status:
        r.review.status === 'completed'
          ? r.review.stoppedEarly
            ? `completed, stopped early: ${r.review.stoppedEarly}`
            : 'completed'
          : `${r.review.status}: ${'reason' in r.review ? r.review.reason : ''}`,
    };
    const v = row.live;
    console.log(
      `live ${l.repo.id}: ${v.status}; ${v.files} files, ${v.kept} findings kept, rejected ${JSON.stringify(v.rejected)}; ${v.usage.calls} calls (${v.usage.cachedCalls} cached), ${v.usage.inputTokens} in / ${v.usage.outputTokens} out, $${v.usage.costUsd.toFixed(5)}`,
    );
  }
}

// Report.
rows.sort((a, b) => a.id.localeCompare(b.id));
const good = rows.filter((r) => !r.error);
for (const r of good) {
  const m = r.similarity.matches
    .map((x) => `${x.name} ${(x.similarity * 100).toFixed(0)}%`)
    .join(', ');
  console.log(
    `${r.id.padEnd(52)} ${r.origin.padEnd(8)} picks ${r.riskFiles.length}${r.authFiles ? (r.hasAuthPick ? ' (auth ✓)' : ' (auth ✗)') : ''}  closest ${(r.similarity.topSimilarity * 100).toFixed(1).padStart(5)}% ${r.similarity.top ?? '-'}${m ? `  MATCH: ${m}` : ''}`,
  );
}
for (const r of rows.filter((x) => x.error)) console.log(`ERROR ${r.id} ${r.error}`);

const withCopies = good.filter((r) => r.copies);
console.log('');
console.log(`Repos: ${good.length} done, ${rows.length - good.length} errors`);
console.log(
  `Risk files picked: ${good.reduce((n, r) => n + r.riskFiles.length, 0)} (auth code picked in ${good.filter((r) => r.authFiles && r.hasAuthPick).length}/${good.filter((r) => r.authFiles).length} repos that have auth code)`,
);
for (const k of ['cosmetic', 'renamed', 'half'])
  console.log(
    `Copy detection (${k}): ${withCopies.filter((r) => r.copies![k]!.detected).length}/${withCopies.length}`,
  );
const flagged = good.filter((r) => r.similarity.matches.length);
console.log(
  `Repos with a tutorial match (≥ ${refs.references.length ? '20' : '-'}%): ${flagged.length}/${good.length} — ${flagged.map((r) => `${r.id} → ${r.similarity.matches[0]!.name}`).join('; ')}`,
);
const live = good.filter((r) => r.live);
if (live.length) {
  const rej: Record<string, number> = {};
  for (const r of live)
    for (const [k, v] of Object.entries(r.live!.rejected)) rej[k] = (rej[k] ?? 0) + v;
  console.log(
    `Live: ${live.length} repos, ${live.reduce((n, r) => n + r.live!.files, 0)} files reviewed, ${live.reduce((n, r) => n + r.live!.kept, 0)} findings kept, rejected ${JSON.stringify(rej)}; cost $${live.reduce((n, r) => n + r.live!.usage.costUsd, 0).toFixed(5)} (list price)`,
  );
}
await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `review-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
