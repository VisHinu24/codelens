/**
 * Runtime stage, M3a part: boots the installed project with no .env (synthesised values, the
 * shim, the fallback ladder) and records which tier it reached. Evaluator-supplied values are
 * decrypted here, passed only into the sandbox, and redacted from every stored log.
 *
 * The stage always completes: a project that can't run is a result (Tier 4), not an error.
 */
import { loadTree } from '@codelens/analyzers';
import {
  reapSandboxes,
  volumeExists,
  type SandboxConfig,
  type SandboxNodeVersion,
  type sandboxLimiter,
} from '@codelens/sandbox';
import type { SecretBox } from '@codelens/server';
import { bootFindings, bootProject, TIER_LABELS, type BootResult } from '@codelens/runtime';
import { runInstall, type SetupResult } from '@codelens/setup';
import { ProjectManifestSchema } from '@codelens/shared';
import type { StageHandler } from './pipeline';
import { setupVolumeName } from './setup';
import { ensureSource } from './source';

type SetupSummary = Omit<SetupResult, 'attempts'>;

export function createRuntimeStage(opts: {
  workRoot: string;
  sandbox: SandboxConfig;
  limiter: ReturnType<typeof sandboxLimiter>;
  /** Opens evaluator .env values; without it they're ignored (and the API refuses them). */
  secrets?: SecretBox;
  tierTimeoutMs?: number;
}): StageHandler {
  return async (ctx) => {
    const manifest = ProjectManifestSchema.parse(await ctx.storage.getJson(ctx.keys.manifest));
    const setup = await ctx.storage.getJson<SetupSummary>(ctx.keys.setupFile('result.json'));

    const save = async (result: BootResult) => {
      const logKeys: Record<number, string> = {};
      for (const a of result.attempts) {
        logKeys[a.tier] = await ctx.storage.putText(ctx.keys.log(`boot-tier${a.tier}.log`), a.log);
      }
      const summary = {
        ...result,
        attempts: result.attempts.map(({ log: _log, ...a }) => ({ ...a, logKey: logKeys[a.tier] })),
      };
      const resultKey = await ctx.storage.putJson(ctx.keys.runtimeFile('boot.json'), summary);
      const { findings, evidence } = bootFindings(result, { logs: logKeys, result: resultKey });
      await ctx.saveFindings('M3a', findings);
      const evidenceKey = await ctx.storage.putJson(
        ctx.keys.runtimeFile('evidence.json'),
        evidence,
      );
      ctx.log.info(
        {
          tier: result.tier,
          label: result.label,
          attempts: result.attempts.map((a) => `${a.tier}:${a.outcome}`),
          envKeys: result.env.length,
          mocks: result.mocks.length,
          durationMs: result.durationMs,
        },
        'boot finished',
      );
      return {
        status: 'completed' as const,
        artefacts: { boot: resultKey, evidence: evidenceKey },
      };
    };
    const notRun = (reason: string): BootResult => ({
      tier: 4,
      label: TIER_LABELS[4],
      reason,
      plan: null,
      attempts: [],
      env: [],
      mocks: [],
      exitsBlocked: [],
      uncaught: [],
      mongo: { version: null, redirects: [] },
      durationMs: 0,
    });

    if (!manifest.backend) return save(notRun('No backend was found in the project.'));
    if (!setup.ok) return save(notRun("The project's dependencies could not be installed."));

    const projectDir = await ensureSource(ctx, opts.workRoot, manifest);
    const tree = await loadTree(projectDir);
    // A retry starts clean: drop sandboxes a previous attempt left (the kept volume stays).
    await reapSandboxes(opts.sandbox.docker, { evaluationId: ctx.evaluationId, keepVolumes: true });

    // A re-run with new env values reuses the install result, but its volume is gone by now:
    // install again the same way (same Node version) into this evaluation's volume.
    let volume = setup.volume;
    let node = setup.node as SandboxNodeVersion;
    if (!volume || !(await volumeExists(opts.sandbox, volume))) {
      ctx.log.info('installed volume not found; installing again for this run');
      const again = await opts.limiter(() =>
        runInstall({
          evaluationId: ctx.evaluationId,
          manifest,
          projectDir,
          files: new Set(tree.files),
          config: opts.sandbox,
          volumeName: setupVolumeName(ctx.evaluationId),
          log: (msg, data) => ctx.log.info(data ?? {}, msg),
        }),
      );
      if (!again.ok || !again.volume)
        return save(
          notRun("The project's dependencies could not be installed again for this run."),
        );
      volume = again.volume;
      node = again.node as SandboxNodeVersion;
    }

    const evaluator =
      ctx.submission.envSealed && opts.secrets
        ? opts.secrets.open(ctx.submission.envSealed)
        : undefined;
    if (ctx.submission.envSealed && !opts.secrets)
      ctx.log.warn('evaluator env values present but ENV_ENCRYPTION_KEY is not set; ignoring them');

    const result = await opts.limiter(() =>
      bootProject({
        evaluationId: ctx.evaluationId,
        manifest,
        read: (f) => tree.read(f),
        config: opts.sandbox,
        volume: volume!,
        node,
        evaluator,
        tierTimeoutMs: opts.tierTimeoutMs,
        log: (msg, data) => ctx.log.info(data ?? {}, msg),
      }),
    );
    return save(result);
  };
}
