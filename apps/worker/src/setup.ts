/**
 * M3 setup stage: installs the project inside the sandbox using the escalation ladder,
 * stores every attempt's log, and keeps the installed volume for the runtime stage.
 *
 * A failed install still completes the stage: the report explains why it failed, and
 * later stages fall back to static evidence.
 */
import { loadTree } from '@codelens/analyzers';
import { reapSandboxes, type SandboxConfig, type sandboxLimiter } from '@codelens/sandbox';
import { runInstall, setupFindings } from '@codelens/setup';
import { ProjectManifestSchema } from '@codelens/shared';
import type { StageHandler } from './pipeline';
import { ensureSource } from './source';

export const setupVolumeName = (evaluationId: string) => `codelens-${evaluationId}-work`;

export function createSetupStage(opts: {
  workRoot: string;
  sandbox: SandboxConfig;
  /** Caps concurrent sandboxes on this worker. */
  limiter: ReturnType<typeof sandboxLimiter>;
  budgetMs?: number;
}): StageHandler {
  return async (ctx) => {
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const projectDir = await ensureSource(ctx, opts.workRoot, manifest);
    const tree = await loadTree(projectDir);

    // A retry starts clean: drop anything a previous attempt of this stage left behind.
    await reapSandboxes(opts.sandbox.docker, { evaluationId: ctx.evaluationId });

    const result = await opts.limiter(() =>
      runInstall({
        evaluationId: ctx.evaluationId,
        manifest,
        projectDir,
        files: new Set(tree.files),
        config: opts.sandbox,
        volumeName: setupVolumeName(ctx.evaluationId),
        budgetMs: opts.budgetMs,
        log: (msg, data) => ctx.log.info(data ?? {}, msg),
      }),
    );

    const logKeys = await Promise.all(
      result.attempts.map((a) =>
        ctx.storage.putText(ctx.keys.log(`install-${String(a.index).padStart(2, '0')}.log`), a.log),
      ),
    );
    const { findings, evidence } = setupFindings(result, logKeys);
    await ctx.saveFindings('M3', findings);

    // Logs live in their own objects; the summary references them by key.
    const summary = {
      ...result,
      attempts: result.attempts.map(({ log: _log, ...a }, i) => ({ ...a, logKey: logKeys[i] })),
    };
    const artefacts: Record<string, string> = {
      result: await ctx.storage.putJson(ctx.keys.setupFile('result.json'), summary),
      evidence: await ctx.storage.putJson(ctx.keys.setupFile('evidence.json'), evidence),
    };
    ctx.log.info(
      {
        ok: result.ok,
        node: result.node,
        targets: result.targets.map((t) => `${t.dir}:${t.ok ? t.rung : t.failure}`),
        attempts: result.attempts.length,
        durationMs: result.durationMs,
      },
      'install finished',
    );
    return { status: 'completed', artefacts };
  };
}
