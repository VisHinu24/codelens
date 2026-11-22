/**
 * M7 quality review stage: the riskiest files reviewed against the checklist (AI, validated,
 * cached per commit) and similarity to common tutorials (computed). Findings are saved as M7,
 * `code_quality`: shown with severity and evidence, never scored. Saves `ai/review.json`,
 * `ai/review-evidence.json` and `ai/review-usage.json`.
 */
import type { AiConfig } from '@codelens/ai';
import { loadReferenceSet, runReview, type ReferenceSet } from '@codelens/review';
import { ProjectManifestSchema, type Evidence, type Finding } from '@codelens/shared';
import { aiSession, readOptional, readSources, readStaticOutputs, usageOf } from './ai-session';
import type { StageHandler } from './pipeline';
import { loadProject } from './source';

export function createReviewStage(opts: {
  workRoot: string;
  ai: AiConfig;
  /** Files reviewed per evaluation (default 6). */
  files?: number;
  /** Defaults to the reference set shipped with @codelens/review. */
  references?: ReferenceSet | null;
}): StageHandler {
  let refs: Promise<ReferenceSet | null> | undefined;
  return async (ctx) => {
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const { tree } = await loadProject(ctx, opts.workRoot, manifest);
    const { lineCounts, texts, contentHash } = await readSources(tree);
    const { importGraph, functions } = await readStaticOutputs(ctx);
    const staticFindings =
      (await readOptional<Finding[]>(ctx, ctx.keys.staticFile('findings.json'))) ?? [];
    const staticEvidence =
      (await readOptional<Evidence[]>(ctx, ctx.keys.staticFile('evidence.json'))) ?? [];
    refs ??= opts.references !== undefined ? Promise.resolve(opts.references) : loadReferenceSet();

    const session = aiSession(ctx, opts.ai, manifest, contentHash);
    const r = await runReview(
      {
        manifest,
        functions,
        importGraph,
        lineCounts,
        fileText: (f) => texts.get(f),
        staticFindings,
        staticEvidence: staticEvidence.map((e) => ({
          id: e.id,
          kind: e.kind,
          ...(e.kind === 'file' ? { ref: e.ref } : {}),
        })),
      },
      {
        ai: session,
        references: await refs,
        ...(ctx.submission.repoUrl ? { repoUrl: ctx.submission.repoUrl } : {}),
        ...(opts.files ? { count: opts.files } : {}),
      },
    );

    await ctx.saveFindings('M7', r.findings);
    const usage = usageOf(session);
    const { evidence, ...rest } = r;
    const artefacts: Record<string, string> = {
      review: await ctx.storage.putJson(ctx.keys.aiFile('review.json'), rest),
      evidence: await ctx.storage.putJson(ctx.keys.aiFile('review-evidence.json'), evidence),
    };
    if (usage)
      artefacts.usage = await ctx.storage.putJson(ctx.keys.aiFile('review-usage.json'), usage);
    ctx.log.info(
      {
        files: r.riskFiles.length,
        review: r.review.status,
        findings: r.findings.length,
        similarity: 'skipped' in r.similarity ? 'skipped' : r.similarity.matches.length,
        ...(usage
          ? { aiCalls: usage.calls, aiCached: usage.cachedCalls, aiCostUsd: usage.costUsd }
          : {}),
      },
      'quality review finished',
    );
    return { status: 'completed', artefacts };
  };
}
