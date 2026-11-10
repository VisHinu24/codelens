/**
 * M6 understanding stage: architecture summary, feature map and diagrams. The computed parts
 * always run; the AI parts (summary, feature names) run when an AI provider is configured, go
 * through the evidence validator, and are cached per commit. Saves `ai/understanding.json`,
 * the diagrams, `ai/understanding-usage.json` (tokens and cost), and the feature map in Postgres.
 */
import type { AiConfig } from '@codelens/ai';
import { apiPlan, type ApiResult } from '@codelens/runtime';
import { ProjectManifestSchema, type Evidence } from '@codelens/shared';
import { understand, type Feature, type RouteRun } from '@codelens/understanding';
import { aiSession, readOptional, readSources, readStaticOutputs, usageOf } from './ai-session';
import type { FeatureRecord, StageHandler } from './pipeline';
import { loadProject } from './source';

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
    const { lineCounts, texts, contentHash } = await readSources(tree);
    const { importGraph, functions } = await readStaticOutputs(ctx);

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

    const session = aiSession(ctx, opts.ai, manifest, contentHash);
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
      session,
    );

    const usage = usageOf(session);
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
    if (usage)
      artefacts.usage = await ctx.storage.putJson(
        ctx.keys.aiFile('understanding-usage.json'),
        usage,
      );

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
