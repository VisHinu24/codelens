/**
 * Phase 10 (M6) benchmark.
 *
 *   npm run bench:understanding                  → architecture, feature map and diagrams for every
 *                                                  supported repo (offline, no AI)
 *   npm run bench:understanding -- --only <id>   → one repo, printing its features and diagrams
 *   npm run bench:understanding -- --live 5      → also the AI summary and feature names for 5 repos
 *
 * Checks: every route and every page lands in exactly one feature; pages are linked to the
 * routes they call; the ER diagram has every model. The Mermaid diagrams are written to
 * benchmark/workdir/understanding/mermaid-check.html, which parses each one with Mermaid itself.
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
import { apiPlan } from '@codelens/runtime';
import { understand, type Understanding, type UnderstandingInput } from '@codelens/understanding';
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

type Row = {
  id: string;
  commit: string;
  routes: number;
  routesInFeatures: number;
  routesInTwoFeatures: number;
  pages: number;
  pagesInFeatures: number;
  pagesLinked: number;
  pagesWithApiCalls: number;
  apiCallsMatched: number;
  features: number;
  featuresWithPageAndRoute: number;
  models: number;
  erEntities: number;
  erRelations: number;
  layers: string[];
  ms: number;
  live?: {
    usage: RunUsage;
    summary: string;
    claimsKept: number;
    claimsRejected: number;
    rejectedReasons: Record<string, number>;
    featuresNamed: number;
    namesRejected: number;
  };
  error?: string;
};

const file = BenchmarkFileSchema.parse(
  JSON.parse(await readFile(join(benchDir, 'repos.json'), 'utf8')),
);
const repos = file.repos.filter(
  (r) => r.layout !== 'unsupported' && (!args.only || r.id === args.only),
);

async function prepare(repo: (typeof repos)[number]) {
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
  const plan = await apiPlan(res.manifest, (f) => tree.read(f));
  const texts = new Map<string, string>();
  for (const f of tree.files)
    if (/\.(c|m)?(j|t)sx?$/.test(f)) {
      const t = await tree.read(f);
      if (t !== null) texts.set(f, t);
    }
  const input: UnderstandingInput = {
    manifest: res.manifest,
    importGraph: res.importGraph,
    functions: res.functions,
    lineCounts: await lineCountsOf(tree),
    routeModels: Object.fromEntries(plan.routes.map((r) => [r.id, r.model])),
    routeRoles: Object.fromEntries(plan.routes.map((r) => [r.id, r.role])),
    evidence: res.evidence,
    fileText: (f) => texts.get(f),
  };
  return { input, commitSha };
}

function measure(
  id: string,
  commit: string,
  input: UnderstandingInput,
  u: Understanding,
  ms: number,
): Row {
  const routeCount = new Map<string, number>();
  for (const f of u.features)
    for (const r of f.routes.filter((x) => x.owned))
      routeCount.set(r.id, (routeCount.get(r.id) ?? 0) + 1);
  const pagesIn = u.features.reduce((n, f) => n + f.pages.length, 0);
  const pagesLinked = u.features.reduce(
    (n, f) => n + f.pages.filter((p) => p.routeIds.length).length,
    0,
  );
  const apiCallFiles = new Set(
    input.manifest.apiCalls.filter((c) => c.routeId).map((c) => c.location.file),
  );
  const er = u.diagrams.er ?? '';
  return {
    id,
    commit,
    routes: input.manifest.routes.length,
    routesInFeatures: routeCount.size,
    routesInTwoFeatures: [...routeCount.values()].filter((n) => n > 1).length,
    pages: input.manifest.pages.length,
    pagesInFeatures: pagesIn,
    pagesLinked,
    apiCallsMatched: input.manifest.apiCalls.filter((c) => c.routeId).length,
    pagesWithApiCalls: input.manifest.pages.filter(
      (p) => p.componentFile && apiCallFiles.has(p.componentFile),
    ).length,
    features: u.features.length,
    featuresWithPageAndRoute: u.features.filter((f) => f.pages.length && f.routes.length).length,
    models: input.manifest.models.length,
    erEntities: (er.match(/^ {2}\S+ \{$/gm) ?? []).length,
    erRelations: (er.match(/ : "/g) ?? []).length,
    layers: u.architecture.layers.map((l) => l.layer),
    ms,
  };
}

const outDir = join(benchDir, 'workdir', 'understanding');
await mkdir(outDir, { recursive: true });

const prepared = await pool(repos, Number(args.concurrency), async (repo) => {
  try {
    return { repo, ...(await prepare(repo)) };
  } catch (err) {
    return { repo, error: String(err).slice(0, 200) };
  }
});

const rows: Row[] = [];
const diagrams: Record<string, { architecture: string; er: string | null }> = {};
for (const p of prepared) {
  if ('error' in p) {
    rows.push({ id: p.repo.id, error: p.error } as Row);
    continue;
  }
  const t0 = Date.now();
  const u = await understand(p.input);
  const row = measure(p.repo.id, p.commitSha, p.input, u, Date.now() - t0);
  diagrams[p.repo.id] = u.diagrams;
  await writeFile(join(outDir, `${p.repo.id}.json`), JSON.stringify(u, null, 2));
  rows.push(row);
  if (args.only) {
    console.log(`\n# ${p.repo.id}: ${u.features.length} features`);
    for (const f of u.features)
      console.log(
        `  ${f.name.padEnd(24)} ${f.status.padEnd(10)} pages ${f.pages.map((x) => x.path).join(', ') || '-'} | routes ${f.routes.length} | models ${f.models.join(', ') || '-'}`,
      );
    console.log('\n' + u.diagrams.architecture + '\n\n' + (u.diagrams.er ?? '(no models)'));
    console.log('\n' + u.architecture.observations.map((o) => `- ${o}`).join('\n'));
  }
}

// Live: the AI summary and feature names.
const liveCount = Number(args.live);
if (liveCount > 0) {
  const config = aiConfigFromEnv(process.env);
  if (config.provider === 'none') throw new Error(`--live: ${config.reason}`);
  const provider = providerFromConfig(config);
  const cache = fileCache(join(benchDir, 'workdir', 'ai-cache'));
  const targets = prepared
    .filter((p) => !('error' in p) && p.input.manifest.routes.length > 0)
    .slice(0, liveCount);
  for (const p of targets) {
    if ('error' in p) continue;
    const run = createAiRun({
      provider,
      models: config.models,
      commit: p.commitSha,
      cache,
      runInputBudget: config.runInputBudget,
      maxInputPerCall: config.maxInputPerCall,
    });
    const u = await understand(p.input, { run, maxInputPerCall: config.maxInputPerCall });
    await writeFile(join(outDir, `${p.repo.id}.live.json`), JSON.stringify(u, null, 2));
    const row = rows.find((r) => r.id === p.repo.id)!;
    const reasons: Record<string, number> = {};
    if (u.summary.status === 'completed')
      for (const r of u.summary.rejected)
        for (const x of r.problems) reasons[x.reason] = (reasons[x.reason] ?? 0) + 1;
    row.live = {
      usage: run.usage(),
      summary:
        u.summary.status === 'completed' ? 'completed' : `${u.summary.status}: ${u.summary.reason}`,
      claimsKept: u.summary.status === 'completed' ? u.summary.claims.length : 0,
      claimsRejected: u.summary.status === 'completed' ? u.summary.rejected.length : 0,
      rejectedReasons: reasons,
      featuresNamed: u.featureNaming.status === 'completed' ? u.featureNaming.named : 0,
      namesRejected: u.featureNaming.status === 'completed' ? u.featureNaming.rejected.length : 0,
    };
    const l = row.live;
    console.log(
      `live ${p.repo.id}: summary ${l.summary}, ${l.claimsKept} kept / ${l.claimsRejected} rejected; features named ${l.featuresNamed}/${row.features} (${l.namesRejected} rejected); ${l.usage.calls} calls (${l.usage.cachedCalls} cached), ${l.usage.inputTokens} in / ${l.usage.outputTokens} out, $${l.usage.costUsd.toFixed(5)}`,
    );
  }
}

// Mermaid check page: parses every diagram with Mermaid and lists the ones that fail.
const page = `<!doctype html><meta charset="utf-8"><title>Mermaid check</title>
<body style="font:14px system-ui;padding:16px"><h1>Mermaid check</h1><pre id="out">running…</pre>
<script type="application/json" id="data">${JSON.stringify(diagrams).replace(/</g, '\\u003c')}</script>
<script type="module">
import mermaid from 'https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs';
mermaid.initialize({ startOnLoad: false });
const data = JSON.parse(document.getElementById('data').textContent);
const failures = []; let ok = 0;
for (const [id, d] of Object.entries(data))
  for (const [kind, text] of Object.entries(d)) {
    if (!text) continue;
    try { await mermaid.parse(text); ok++; } catch (e) { failures.push({ id, kind, error: String(e.message || e).slice(0, 300) }); }
  }
window.mermaidResult = { ok, failures };
document.getElementById('out').textContent = JSON.stringify(window.mermaidResult, null, 2);
</script>`;
await writeFile(join(outDir, 'mermaid-check.html'), page);

// Report.
const good = rows.filter((r) => !r.error);
const sum = (k: keyof Row) => good.reduce((n, r) => n + (r[k] as number), 0);
for (const r of rows) {
  if (r.error) console.log(`ERROR  ${r.id.padEnd(48)} ${r.error}`);
  else
    console.log(
      `${r.routesInFeatures === r.routes && r.pagesInFeatures === r.pages && !r.routesInTwoFeatures ? 'OK  ' : 'MISS'}   ${r.id.padEnd(48)} features ${String(r.features).padStart(3)}  routes ${r.routesInFeatures}/${r.routes}  pages ${r.pagesInFeatures}/${r.pages} (linked ${r.pagesLinked})  ER ${r.erEntities}/${r.models} entities, ${r.erRelations} relations`,
    );
}
const covered = good.filter(
  (r) => r.routesInFeatures === r.routes && r.pagesInFeatures === r.pages && !r.routesInTwoFeatures,
);
console.log('');
console.log(`Repos: ${good.length} done, ${rows.length - good.length} errors`);
console.log(`Every route and page in exactly one feature: ${covered.length}/${good.length} repos`);
console.log(
  `Routes in a feature: ${sum('routesInFeatures')}/${sum('routes')}; pages: ${sum('pagesInFeatures')}/${sum('pages')}`,
);
console.log(
  `Pages linked to the routes they call: ${sum('pagesLinked')}/${sum('pages')} (pages whose own file calls the API: ${sum('pagesWithApiCalls')})`,
);
const withCalls = good.filter((r) => r.apiCallsMatched > 0);
console.log(
  `  in the ${withCalls.length} repos where static analysis found frontend API calls: ${withCalls.reduce((n, r) => n + r.pagesLinked, 0)}/${withCalls.reduce((n, r) => n + r.pages, 0)} pages linked; ${good.length - withCalls.length} repos have no API calls it recognises (RTK Query, path constants)`,
);
console.log(
  `Features: ${sum('features')} (${sum('featuresWithPageAndRoute')} with both a page and a route)`,
);
console.log(
  `ER: ${sum('erEntities')}/${sum('models')} models drawn, ${sum('erRelations')} relations`,
);
const live = good.filter((r) => r.live);
if (live.length) {
  const cost = live.reduce((n, r) => n + r.live!.usage.costUsd, 0);
  console.log(
    `Live: ${live.length} repos; summary claims kept ${live.reduce((n, r) => n + r.live!.claimsKept, 0)}, rejected ${live.reduce((n, r) => n + r.live!.claimsRejected, 0)}; features named ${live.reduce((n, r) => n + r.live!.featuresNamed, 0)}/${live.reduce((n, r) => n + r.features, 0)}; cost $${cost.toFixed(5)} (list price)`,
  );
}
console.log(`Mermaid check page: ${join(outDir, 'mermaid-check.html')}`);
await mkdir(join(benchDir, 'results'), { recursive: true });
const out = join(
  benchDir,
  'results',
  `understanding-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
);
await writeFile(out, JSON.stringify(rows, null, 2));
console.log(`Saved ${out}`);
