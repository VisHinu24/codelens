/**
 * M6 understanding stage: architecture summary, feature map and diagrams. The computed parts
 * always run; the AI parts (summary, feature names) run when an AI provider is configured, go
 * through the evidence validator, and are cached per commit. Saves `ai/understanding.json`,
 * the diagrams, `ai/usage.json` (tokens and cost), and the feature map in Postgres.
 */
import {
  createAiRun,
  providerFromConfig,
  storageCache,
  type AiConfig,
  type AiRun,
} from '@codelens/ai';
import { apiPlan, type ApiResult } from '@codelens/runtime';
import { aiCachePrefix, ProjectManifestSchema, type Evidence } from '@codelens/shared';
import {
  understand,
  type Feature,
  type FunctionInfo,
  type RouteRun,
} from '@codelens/understanding';
import { createHash } from 'node:crypto';
import type { FeatureRecord, StageContext, StageHandler } from './pipeline';
import { loadProject } from './source';

const SOURCE = /\.(c|m)?(j|t)sx?$/;

async function readOptional<T>(ctx: StageContext, key: string): Promise<T | null> {
  return (await ctx.storage.exists(key)) ? ctx.storage.getJson<T>(key) : null;
}

const ENDPOINT_STATUS = { pass: 'passed', fail: 'failed' } as const;

export function toFeatureRecord(f: Feature): FeatureRecord {
  const page = f.pages[0];
  return {
    name: f.name,
    description: f.description,
    pageRef: page
      ? { path: page.path, component: page.component, file: page.file, line: page.line }
      : null,
    models: f.models,
    status: f.status,
    endpoints: f.routes
      .filter((r) => r.owned)
      .map((r) => ({
        method: r.method,
        path: r.path,
        handlerRef: { file: r.handler.file, ...(r.handler.line ? { line: r.handler.line } : {}) },
        status:
          r.status === 'pass' || r.status === 'fail' ? ENDPOINT_STATUS[r.status] : 'not_executed',
        statusDetail: r.status === 'not_tested' ? 'API tests did not run' : r.reason || null,
        latencyMs: r.latencyMs,
      })),
  };
}

export function createUnderstandingStage(opts: { workRoot: string; ai: AiConfig }): StageHandler {
  return async (ctx) => {
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const { tree } = await loadProject(ctx, opts.workRoot, manifest);

    // Line counts for the validator, source text for page → route links, and a content hash
    // for the AI cache when there is no commit (zip uploads).
    const lineCounts = new Map<string, number>();
    const texts = new Map<string, string>();
    const hash = createHash('sha256');
    for (const file of tree.files) {
      const text = await tree.read(file);
      if (text === null) continue;
      lineCounts.set(file, text.length === 0 ? 0 : text.split('\n').length);
      if (SOURCE.test(file)) texts.set(file, text);
      hash.update(file).update('\u0000').update(text).update('\u0000');
    }

    const importGraph =
      (await readOptional<Record<string, string[]>>(
        ctx,
        ctx.keys.staticFile('import-graph.json'),
      )) ?? {};
    const functions =
      (await readOptional<FunctionInfo[]>(ctx, ctx.keys.astIndex('functions.json'))) ?? [];
    const evidence: Evidence[] = [];
    for (const key of [
      ctx.keys.staticFile('evidence.json'),
      ctx.keys.setupFile('evidence.json'),
      ctx.keys.runtimeFile('evidence.json'),
      ctx.keys.apiFile('evidence.json'),
    ])
      evidence.push(...((await readOptional<Evidence[]>(ctx, key)) ?? []));

    const plan = await apiPlan(manifest, (f) => tree.read(f));
    const api = await readOptional<Pick<ApiResult, 'routes'>>(ctx, ctx.keys.apiFile('result.json'));
    const routeRuns: RouteRun[] | undefined = api?.routes.map((r) => ({
      routeId: r.routeId,
      status: r.status,
      reason: r.reason,
      latencyMs: r.latencyMs,
    }));

    let run: AiRun | null = null;
    let maxInputPerCall = 0;
    if (opts.ai.provider !== 'none') {
      maxInputPerCall = opts.ai.maxInputPerCall;
      run = createAiRun({
        provider: providerFromConfig(opts.ai),
        models: opts.ai.models,
        commit: manifest.source.commitSha ?? `zip-${hash.digest('hex').slice(0, 40)}`,
        cache: storageCache(ctx.storage, aiCachePrefix(ctx.orgId)),
        runInputBudget: opts.ai.runInputBudget,
        maxInputPerCall,
      });
    }

    const u = await understand(
      {
        manifest,
        importGraph,
        functions,
        lineCounts,
        routeModels: Object.fromEntries(plan.routes.map((r) => [r.id, r.model])),
        routeRoles: Object.fromEntries(plan.routes.map((r) => [r.id, r.role])),
        ...(routeRuns ? { routeRuns } : {}),
        fileText: (f) => texts.get(f),
        evidence,
      },
      run
        ? { run, maxInputPerCall }
        : { off: opts.ai.provider === 'none' ? opts.ai.reason : 'AI is off' },
    );

    const usage = run?.usage() ?? null;
    const artefacts: Record<string, string> = {
      understanding: await ctx.storage.putJson(ctx.keys.aiFile('understanding.json'), u),
      architectureDiagram: await ctx.storage.putText(
        ctx.keys.aiFile('architecture.mmd'),
        u.diagrams.architecture,
      ),
      apiTable: await ctx.storage.putText(
        ctx.keys.aiFile('api-table.md'),
        u.api.markdown,
        'text/markdown; charset=utf-8',
      ),
    };
    if (u.diagrams.er)
      artefacts.erDiagram = await ctx.storage.putText(ctx.keys.aiFile('er.mmd'), u.diagrams.er);
    if (usage) artefacts.usage = await ctx.storage.putJson(ctx.keys.aiFile('usage.json'), usage);

    await ctx.saveFeatureMap(u.features.map(toFeatureRecord));
    ctx.log.info(
      {
        features: u.features.length,
        summary: u.summary.status,
        featureNaming: u.featureNaming.status,
        ...(usage
          ? { aiCalls: usage.calls, aiCached: usage.cachedCalls, aiCostUsd: usage.costUsd }
          : {}),
      },
      'understanding finished',
    );
    return { status: 'completed', artefacts };
  };
}
