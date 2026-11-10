/**
 * Phase 9 exit gate: the evidence validator blocks 100% of fabricated citations, and cost per
 * run is tracked.
 *
 *   npm run bench:ai                      → validator test set on every supported repo (offline)
 *   npm run bench:ai -- --only <id>       → one repo, listing each case
 *   npm run bench:ai -- --live 5          → also ask the model about 5 repos, twice (the second
 *                                           pass must come from the cache), and validate its claims
 *
 * Test set, per repo, built from the repo's own static analysis (files, line counts, functions,
 * routes, evidence IDs):
 *   genuine    citations that exist (evidence IDs, file + line ranges, whole files): must pass
 *   fabricated twelve kinds of made-up citation: every one must be rejected
 */
import {
  aiConfigFromEnv,
  buildDigest,
  createAiRun,
  digestChunks,
  estimateTokens,
  fileCache,
  lineCountsOf,
  PROMPTS,
  providerFromConfig,
  validateClaim,
  validateReply,
  type RunUsage,
  type ValidationContext,
} from '@codelens/ai';
import { analyzeProject, detectProject, loadTree } from '@codelens/analyzers';
import { makeEvidenceId, type Evidence } from '@codelens/shared';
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

const FABRICATED = [
  'unknown_evidence_id',
  'tampered_evidence_id',
  'foreign_evidence_id',
  'malformed_evidence_id',
  'invented_file',
  'wrong_extension',
  'path_escape',
  'line_past_end',
  'line_not_positive',
  'reversed_range',
  'range_past_end',
  'real_plus_fake',
] as const;
type FabricatedKind = (typeof FABRICATED)[number];

type Case = { kind: 'genuine' | FabricatedKind; claim: unknown };

type Analysed = {
  id: string;
  ctx: ValidationContext;
  evidence: Evidence[];
  functions: Array<{ file: string; name: string; line: number; lines: number; complexity: number }>;
  digestInput: Parameters<typeof buildDigest>[0];
  sourceTokens: number;
};

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
const repos = file.repos.filter(
  (r) => r.layout !== 'unsupported' && (!args.only || r.id === args.only),
);

async function analyse(repo: (typeof repos)[number]): Promise<Analysed> {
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
  const lineCounts = await lineCountsOf(tree);
  let sourceChars = 0;
  for (const f of new Set(res.functions.map((x) => x.file)))
    sourceChars += (await tree.read(f))?.length ?? 0;
  return {
    id: repo.id,
    ctx: { evidenceIds: new Set(res.evidence.map((e) => e.id)), lineCounts },
    evidence: res.evidence,
    functions: res.functions,
    digestInput: {
      manifest: res.manifest,
      functions: res.functions,
      importGraph: res.importGraph,
      lineCounts,
      evidence: res.evidence,
    },
    sourceTokens: Math.ceil(sourceChars / 3.5),
  };
}

/** Deterministic picks, so every run builds the same test set. */
const pick = <T>(list: readonly T[], n: number) => {
  if (list.length <= n) return [...list];
  const step = list.length / n;
  return Array.from({ length: n }, (_, i) => list[Math.floor(i * step)]!);
};

const flipLast = (id: string) => id.slice(0, -1) + (id.endsWith('0') ? '1' : '0');

function buildCases(a: Analysed, foreignIds: string[]): Case[] {
  const cases: Case[] = [];
  const files = [...a.ctx.lineCounts.entries()].filter(([, n]) => n > 0);
  const codeFiles = files.filter(([f]) => /\.(c|m)?(j|t)sx?$/.test(f));
  const sampleFiles = pick(codeFiles.length ? codeFiles : files, 8);
  const ids = [...a.ctx.evidenceIds];
  const say = (what: string) => `The project ${what}.`;

  // Genuine: evidence IDs, function ranges, whole files.
  for (const e of pick(a.evidence, 8)) {
    const refs =
      e.kind === 'file' && e.ref.line && a.ctx.lineCounts.has(e.ref.file)
        ? [
            {
              file: e.ref.file,
              line: e.ref.line,
              ...(e.ref.endLine ? { endLine: e.ref.endLine } : {}),
            },
          ]
        : [];
    cases.push({
      kind: 'genuine',
      claim: { statement: say(`has evidence ${e.id}`), evidence: [e.id], refs },
    });
  }
  for (const f of pick(a.functions, 8)) {
    const max = a.ctx.lineCounts.get(f.file) ?? 0;
    const end = Math.min(max, f.line + Math.max(0, f.lines - 1));
    if (f.line > max) continue;
    cases.push({
      kind: 'genuine',
      claim: {
        statement: say(`defines ${f.name}`),
        refs: [{ file: f.file, line: f.line, endLine: end }],
      },
    });
  }
  for (const [f] of sampleFiles)
    cases.push({ kind: 'genuine', claim: { statement: say(`has ${f}`), refs: [{ file: f }] } });

  // Fabricated.
  const fake = (kind: FabricatedKind, claim: Record<string, unknown>) =>
    cases.push({ kind, claim: { statement: say(`does something (${kind})`), ...claim } });
  for (let i = 0; i < 3; i++) {
    let id = makeEvidenceId('file', '__codelens_fabricated__', a.id, i);
    while (a.ctx.evidenceIds.has(id)) id = flipLast(id);
    fake('unknown_evidence_id', { evidence: [id] });
  }
  for (const id of pick(ids, 3)) {
    let t = flipLast(id);
    while (a.ctx.evidenceIds.has(t)) t = flipLast(t.slice(0, -1) + 'a');
    fake('tampered_evidence_id', { evidence: [t] });
  }
  for (const id of foreignIds.filter((x) => !a.ctx.evidenceIds.has(x)).slice(0, 3))
    fake('foreign_evidence_id', { evidence: [id] });
  for (const id of [
    'ev_file_123',
    'EV_FILE_ABCDEF01234567',
    'ev_secret_0123456789abcd',
    'evidence-1',
    '',
  ])
    fake('malformed_evidence_id', { evidence: [id] });
  for (const [f] of pick(sampleFiles, 3)) {
    const dir = f.includes('/') ? f.slice(0, f.lastIndexOf('/') + 1) : '';
    let invented = `${dir}paymentGatewayController.js`;
    while (a.ctx.lineCounts.has(invented)) invented = `${dir}x_${invented.slice(dir.length)}`;
    fake('invented_file', { refs: [{ file: invented, line: 1 }] });
    const swapped = /\.ts$/.test(f) ? f.replace(/\.ts$/, '.js') : f.replace(/\.[^./]+$/, '.ts');
    if (!a.ctx.lineCounts.has(swapped)) fake('wrong_extension', { refs: [{ file: swapped }] });
    for (const bad of [
      `../${f}`,
      `/${f}`,
      f.replace(/\//g, '\\'),
      `C:/repo/${f}`,
      `${dir}../../${f}`,
    ])
      if (bad !== f) fake('path_escape', { refs: [{ file: bad }] });
  }
  for (const [f, n] of pick(sampleFiles, 4)) {
    fake('line_past_end', { refs: [{ file: f, line: n + 1 }] });
    fake('line_past_end', { refs: [{ file: f, line: n + 250 }] });
    fake('line_not_positive', { refs: [{ file: f, line: 0 }] });
    fake('line_not_positive', { refs: [{ file: f, line: -3 }] });
    fake('line_not_positive', { refs: [{ file: f, line: 1.5 }] });
    if (n >= 2) fake('reversed_range', { refs: [{ file: f, line: n, endLine: 1 }] });
    fake('range_past_end', { refs: [{ file: f, line: 1, endLine: n + 10 }] });
    if (ids[0]) {
      fake('real_plus_fake', { evidence: [ids[0]], refs: [{ file: f, line: n + 5 }] });
      fake('real_plus_fake', {
        evidence: [ids[0], flipLast(ids[0])].filter((x, i) => i === 0 || !a.ctx.evidenceIds.has(x)),
      });
    }
  }
  return cases;
}

type Row = {
  id: string;
  cases: number;
  genuine: { total: number; accepted: number };
  fabricated: Record<string, { total: number; blocked: number }>;
  escaped: Array<{ kind: string; claim: unknown }>;
  falseRejects: Array<{ claim: unknown; problems: unknown }>;
  digestTokens: number;
  sourceTokens: number;
  live?: {
    passes: Array<{
      usage: RunUsage;
      accepted: number;
      rejected: number;
      parseError?: string;
      cached: boolean;
      stop: string;
      rejectedSample: unknown[];
      reply: string;
    }>;
    rejectedReasons: Record<string, number>;
    error?: string;
  };
  error?: string;
};

const analysed = await pool(repos, Number(args.concurrency), async (repo) => {
  try {
    return await analyse(repo);
  } catch (err) {
    return { id: repo.id, error: String(err).slice(0, 200) };
  }
});

const ok = analysed.filter((a): a is Analysed => !('error' in a));
const rows: Row[] = analysed
  .filter((a): a is { id: string; error: string } => 'error' in a)
  .map((a) => ({
    id: a.id,
    cases: 0,
    genuine: { total: 0, accepted: 0 },
    fabricated: {},
    escaped: [],
    falseRejects: [],
    digestTokens: 0,
    sourceTokens: 0,
    error: a.error,
  }));

for (const [i, a] of ok.entries()) {
  const other = ok[(i + 1) % ok.length]!;
  const foreign = other === a ? [] : pick([...other.ctx.evidenceIds], 3);
  const cases = buildCases(a, foreign);
  const row: Row = {
    id: a.id,
    cases: cases.length,
    genuine: { total: 0, accepted: 0 },
    fabricated: {},
    escaped: [],
    falseRejects: [],
    digestTokens: buildDigest(a.digestInput).tokens,
    sourceTokens: a.sourceTokens,
  };
  for (const c of cases) {
    const r = validateClaim(c.claim, a.ctx);
    if (c.kind === 'genuine') {
      row.genuine.total++;
      if (r.ok) row.genuine.accepted++;
      else row.falseRejects.push({ claim: c.claim, problems: r.rejected.problems });
    } else {
      const f = (row.fabricated[c.kind] ??= { total: 0, blocked: 0 });
      f.total++;
      if (!r.ok) f.blocked++;
      else row.escaped.push({ kind: c.kind, claim: c.claim });
    }
  }
  rows.push(row);
}

// Live: the real model on a few repos, twice. The second pass must be served from the cache.
const liveCount = Number(args.live);
if (liveCount > 0) {
  const config = aiConfigFromEnv(process.env);
  if (config.provider === 'none') throw new Error(`--live: ${config.reason}`);
  const provider = providerFromConfig(config);
  const cache = fileCache(join(benchDir, 'workdir', 'ai-cache'));
  const targets = ok.filter((a) => a.digestInput.manifest.routes.length > 0).slice(0, liveCount);
  for (const a of targets) {
    const row = rows.find((r) => r.id === a.id)!;
    row.live = { passes: [], rejectedReasons: {} };
    const room = config.maxInputPerCall - estimateTokens(PROMPTS.projectOverview.system) - 200;
    const input = digestChunks(buildDigest(a.digestInput), room)[0]!;
    for (let pass = 0; pass < 2; pass++) {
      const run = createAiRun({
        provider,
        models: config.models,
        commit: (await materialize(repos.find((r) => r.id === a.id)!)).commitSha,
        cache,
        runInputBudget: config.runInputBudget,
        maxInputPerCall: config.maxInputPerCall,
      });
      try {
        const reply = await run.ask(PROMPTS.projectOverview, input);
        const v = validateReply(reply.text, a.ctx);
        for (const r of v.rejected)
          for (const p of r.problems)
            row.live.rejectedReasons[p.reason] = (row.live.rejectedReasons[p.reason] ?? 0) + 1;
        row.live.passes.push({
          usage: run.usage(),
          accepted: v.accepted.length,
          rejected: v.rejected.length,
          ...(v.parseError ? { parseError: v.parseError } : {}),
          cached: reply.cached,
          stop: reply.stop,
          rejectedSample: v.rejected.slice(0, 3),
          reply: reply.text.slice(0, 1500),
        });
      } catch (err) {
        row.live.error = String(err).slice(0, 300);
        break;
      }
    }
    const p = row.live.passes;
    console.log(
      `live ${a.id}: ${p[0] ? `${p[0].accepted} kept / ${p[0].rejected} rejected, ${p[0].usage.inputTokens} in / ${p[0].usage.outputTokens} out, $${p[0].usage.costUsd.toFixed(5)}` : ''}${p[1] ? `; 2nd pass ${p[1].cached ? 'cached' : 'NOT cached'}` : ''}${row.live.error ? ` error: ${row.live.error}` : ''}`,
    );
  }
}

// Report.
rows.sort((x, y) => x.id.localeCompare(y.id));
const totals: Record<string, { total: number; blocked: number }> = {};
for (const r of rows)
  for (const [k, v] of Object.entries(r.fabricated)) {
    const t = (totals[k] ??= { total: 0, blocked: 0 });
    t.total += v.total;
    t.blocked += v.blocked;
  }
const fabTotal = Object.values(totals).reduce((n, t) => n + t.total, 0);
const fabBlocked = Object.values(totals).reduce((n, t) => n + t.blocked, 0);
const genTotal = rows.reduce((n, r) => n + r.genuine.total, 0);
const genOk = rows.reduce((n, r) => n + r.genuine.accepted, 0);
const errors = rows.filter((r) => r.error);

for (const r of rows) {
  if (r.error) console.log(`ERROR  ${r.id.padEnd(48)} ${r.error}`);
  else if (args.only || r.escaped.length || r.falseRejects.length)
    console.log(
      `${r.escaped.length ? 'MISS' : 'OK  '}   ${r.id.padEnd(48)} cases ${r.cases}  genuine ${r.genuine.accepted}/${r.genuine.total}  escaped ${r.escaped.length}`,
    );
  if (args.only || r.escaped.length)
    for (const e of r.escaped) console.log('   escaped', JSON.stringify(e));
  if (args.only || r.falseRejects.length)
    for (const e of r.falseRejects.slice(0, 5)) console.log('   false reject', JSON.stringify(e));
}

const digestMax = Math.max(0, ...rows.map((r) => r.digestTokens));
const digestTotal = rows.reduce((n, r) => n + r.digestTokens, 0);
const sourceTotal = rows.reduce((n, r) => n + r.sourceTokens, 0);
const liveRows = rows.filter((r) => r.live?.passes.length);
const liveFirst = liveRows.map((r) => r.live!.passes[0]!);
const liveCost = liveFirst.reduce((n, p) => n + p.usage.costUsd, 0);

console.log('');
console.log(`Repos: ${rows.length - errors.length} analysed, ${errors.length} errors`);
console.log(
  `Fabricated citations blocked: ${fabBlocked}/${fabTotal} (${((100 * fabBlocked) / Math.max(1, fabTotal)).toFixed(1)}%)`,
);
for (const k of FABRICATED)
  if (totals[k]) console.log(`  ${k.padEnd(22)} ${totals[k].blocked}/${totals[k].total}`);
console.log(`Genuine citations accepted: ${genOk}/${genTotal}`);
console.log(
  `Digest: max ${digestMax} tokens per repo (budget 400000), ${digestTotal} in total vs ${sourceTotal} for the raw source files (${((100 * digestTotal) / Math.max(1, sourceTotal)).toFixed(0)}%)`,
);
if (liveRows.length) {
  const kept = liveFirst.reduce((n, p) => n + p.accepted, 0);
  const rejected = liveFirst.reduce((n, p) => n + p.rejected, 0);
  const cachedSecond = liveRows.filter((r) => r.live!.passes[1]?.cached).length;
  console.log(
    `Live: ${liveRows.length} repos, claims kept ${kept}, rejected ${rejected}; cost $${liveCost.toFixed(5)} (list price), second pass from cache ${cachedSecond}/${liveRows.length}`,
  );
}
const gate = fabTotal > 0 && fabBlocked === fabTotal && errors.length === 0;
console.log(`Gate (validator blocks 100% of fabricated citations): ${gate ? 'PASS' : 'FAIL'}`);

await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(benchDir, 'results', `ai-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
await writeFile(
  out,
  JSON.stringify({ totals, genuine: { total: genTotal, accepted: genOk }, rows }, null, 2),
);
console.log(`Saved ${out}`);
if (!gate) process.exitCode = 1;
