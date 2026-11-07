/**
 * M2 static analysis stage: reads the manifest from ingest, analyses the source
 * (no code is executed), then saves the enriched manifest, the static report and
 * the findings. Findings also go to Postgres for the report.
 */
import { analyzeProject, loadTree } from '@codelens/analyzers';
import { ProjectManifestSchema } from '@codelens/shared';
import type { StageHandler } from './pipeline';
import { ensureSource } from './source';

export function createStaticAnalysisStage(opts: {
  workRoot: string;
  /** npm audit needs the registry; tests can switch it off. */
  audit?: boolean;
  eslint?: boolean;
}): StageHandler {
  return async (ctx) => {
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const projectDir = await ensureSource(ctx, opts.workRoot, manifest);
    const tree = await loadTree(projectDir);

    const res = await analyzeProject(tree, manifest, {
      projectDir,
      audit: opts.audit ?? true,
      eslint: opts.eslint ?? true,
    });

    const put = (name: string, value: unknown) =>
      ctx.storage.putJson(ctx.keys.staticFile(name), value);
    const artefacts: Record<string, string> = {
      manifest: await ctx.storage.putJson(ctx.keys.manifest, res.manifest),
      report: await put('report.json', res.report),
      findings: await put('findings.json', res.findings),
      evidence: await put('evidence.json', res.evidence),
      importGraph: await put('import-graph.json', res.importGraph),
      functions: await ctx.storage.putJson(ctx.keys.astIndex('functions.json'), res.functions),
      clones: await put('clones.json', res.clones),
      audit: await put('audit.json', res.report.audit),
    };
    if (res.eslint) artefacts.eslint = await put('eslint.json', res.eslint);

    await ctx.saveFindings('M2', res.findings);
    ctx.log.info(
      { ...res.report.counts, durationMs: res.report.durationMs, timings: res.report.timings },
      'static analysis finished',
    );
    return { status: 'completed', artefacts };
  };
}
