/**
 * M9 scoring stage, last in the pipeline. Reads what the earlier stages stored (manifest, static
 * report, install result, runtime result, API results, M6 layers) plus the feature map and
 * findings in Postgres, computes each category's raw score with its formula and evidence, and
 * saves them. The total, band and red flags come from `rescore`, which also runs whenever the
 * weights change, a category is overridden or the viva is graded.
 */
import type { PrismaClient } from '@codelens/db';
import {
  saveCategoryResults,
  scoreProject,
  type ApiSummary,
  type RunSummary,
  type ScoringFinding,
  type ScoringInput,
  type SetupSummary,
  type StaticSummary,
} from '@codelens/scoring';
import { ProjectManifestSchema } from '@codelens/shared';
import { buildArchitecture, type ArchitectureFacts } from '@codelens/understanding';
import { readOptional, readStaticOutputs } from './ai-session';
import type { StageContext, StageHandler } from './pipeline';
import { loadProject } from './source';

/** M6's layers when the understanding stage saved them, else worked out again (no AI). */
async function layersOf(ctx: StageContext, workRoot: string) {
  const u = await readOptional<{ architecture?: Pick<ArchitectureFacts, 'layers'> }>(
    ctx,
    ctx.keys.aiFile('understanding.json'),
  );
  if (u?.architecture?.layers) return { layers: u.architecture.layers };
  const { manifest, tree } = await loadProject(ctx, workRoot);
  const { importGraph, functions } = await readStaticOutputs(ctx);
  return buildArchitecture({
    manifest,
    importGraph,
    functions,
    lineCounts: new Map(tree.files.map((f) => [f, 1])),
  });
}

export function createScoringStage(opts: { prisma: PrismaClient; workRoot: string }): StageHandler {
  return async (ctx) => {
    const { prisma } = opts;
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const keys = {
      manifest: ctx.keys.manifest,
      static: ctx.keys.staticFile('report.json'),
      setup: ctx.keys.setupFile('result.json'),
      run: ctx.keys.runtimeFile('run.json'),
      api: ctx.keys.apiFile('result.json'),
    };
    const [staticReport, setup, run, api, features, findings] = await Promise.all([
      readOptional<StaticSummary>(ctx, keys.static),
      readOptional<SetupSummary>(ctx, keys.setup),
      readOptional<RunSummary>(ctx, keys.run),
      readOptional<ApiSummary>(ctx, keys.api),
      prisma.feature.findMany({
        where: { evaluationId: ctx.evaluationId },
        select: { name: true, status: true, endpoints: { select: { method: true, path: true } } },
        orderBy: { name: 'asc' },
      }),
      prisma.finding.findMany({
        where: { evaluationId: ctx.evaluationId },
        select: {
          id: true,
          module: true,
          category: true,
          severity: true,
          title: true,
          ruleId: true,
          source: true,
        },
        orderBy: [{ module: 'asc' }, { title: 'asc' }, { id: 'asc' }],
      }),
    ]);
    const architecture = await layersOf(ctx, opts.workRoot);

    const artefacts: Record<string, string> = {};
    const present = { static: staticReport, setup, run, api } as const;
    for (const [name, key] of Object.entries(keys))
      if (name === 'manifest' || present[name as keyof typeof present]) artefacts[name] = key;

    const results = scoreProject({
      manifest,
      static: staticReport,
      architecture,
      setup,
      run,
      api,
      features: featuresWithRoutes(features, api),
      findings: findings as ScoringFinding[],
      artefacts,
    });
    const summary = await saveCategoryResults(prisma, ctx.evaluationId, results);
    const key = await ctx.storage.putJson(ctx.keys.stageResult('scoring'), {
      categories: results,
      summary,
    });
    ctx.log.info(
      {
        total: summary?.total,
        band: summary?.band,
        raw: Object.fromEntries(results.map((r) => [r.category, r.raw])),
        redFlags: summary?.redFlags.length ?? 0,
      },
      'scored',
    );
    return { status: 'completed', artefacts: { result: key } };
  };
}

/** Feature rows with the API route ids of their endpoints (matched by method and path). */
function featuresWithRoutes(
  rows: ReadonlyArray<{
    name: string;
    status: ScoringInput['features'][number]['status'];
    endpoints: ReadonlyArray<{ method: string; path: string }>;
  }>,
  api: ApiSummary | null,
): ScoringInput['features'] {
  const ids = new Map((api?.routes ?? []).map((r) => [`${r.method} ${r.path}`, r.routeId]));
  return rows.map(({ endpoints, ...f }) => ({
    ...f,
    routeIds: endpoints
      .map((e) => ids.get(`${e.method} ${e.path}`))
      .filter((id): id is string => !!id),
  }));
}
