/**
 * Runtime stage (M3a + M4): boots the installed project with no .env (synthesised values, the
 * shim, the fallback ladder), seeds data, starts the frontend, checks both stay up for 60 s and
 * classifies the run (Running / Partially running / Failed, with root causes). Evaluator-supplied values are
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
import {
  bootFindings,
  runFindings,
  runProject,
  STATUS_LABELS,
  TIER_LABELS,
  type BootResult,
  type RunResult,
} from '@codelens/runtime';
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

    const save = async (run: RunResult) => {
      const result = run.boot;
      const logKeys: Record<number, string> = {};
      for (const a of result.attempts) {
        logKeys[a.tier] = await ctx.storage.putText(ctx.keys.log(`boot-tier${a.tier}.log`), a.log);
      }
      // M4 logs: frontend attempts, seed script, backend build.
      const extra: Record<string, string> = {};
      const frontendLog = (run.frontend?.attempts ?? [])
        .map((a) => `### ${a.kind}: ${a.command}  (${a.outcome})\n${a.log}`)
        .join('\n\n');
      if (frontendLog.trim()) extra.frontend = frontendLog;
      if (run.seed?.log.trim()) extra.seed = run.seed.log;
      if (run.prebuild?.log.trim()) extra.prebuild = run.prebuild.log;
      const extraKeys: Record<string, string> = {};
      for (const [name, text] of Object.entries(extra))
        extraKeys[name] = await ctx.storage.putText(ctx.keys.log(`run-${name}.log`), text);

      const summary = {
        ...result,
        attempts: result.attempts.map(({ log: _log, ...a }) => ({ ...a, logKey: logKeys[a.tier] })),
      };
      const resultKey = await ctx.storage.putJson(ctx.keys.runtimeFile('boot.json'), summary);
      const runKey = await ctx.storage.putJson(ctx.keys.runtimeFile('run.json'), {
        ...run,
        boot: { tier: result.tier, label: result.label, reason: result.reason, resultKey },
        prebuild: run.prebuild && { ...run.prebuild, log: undefined, logKey: extraKeys.prebuild },
        frontend: run.frontend && {
          ...run.frontend,
          attempts: run.frontend.attempts.map(({ log: _log, ...a }) => a),
          logKey: extraKeys.frontend,
        },
        seed: run.seed && { ...run.seed, log: undefined, logKey: extraKeys.seed },
      });
      const m3a = bootFindings(result, { logs: logKeys, result: resultKey });
      const upTier = result.running?.tier ?? result.attempts[0]?.tier;
      const backendLog = upTier ? result.attempts.find((a) => a.tier === upTier)?.log : undefined;
      const m4 = runFindings(run, {
        result: runKey,
        logs: {
          backend: upTier ? logKeys[upTier] : undefined,
          frontend: extraKeys.frontend,
          seed: extraKeys.seed,
          prebuild: extraKeys.prebuild,
        },
        logText: { backend: backendLog, ...extra },
      });
      await ctx.saveFindings('M3a', m3a.findings);
      await ctx.saveFindings('M4', m4.findings);
      const evidenceKey = await ctx.storage.putJson(ctx.keys.runtimeFile('evidence.json'), [
        ...m3a.evidence,
        ...m4.evidence,
      ]);
      ctx.log.info(
        {
          status: run.status,
          causes: run.causes.map((c) => `${c.part}:${c.category}`),
          tier: result.tier,
          attempts: result.attempts.map((a) => `${a.tier}:${a.outcome}`),
          frontend: run.frontend?.mode ?? null,
          seed: run.seed?.source ?? null,
          envKeys: result.env.length,
          mocks: result.mocks.length,
          durationMs: run.durationMs,
        },
        'runtime verification finished',
      );
      return {
        status: 'completed' as const,
        artefacts: { run: runKey, boot: resultKey, evidence: evidenceKey },
      };
    };
    const notRun = (
      reason: string,
      category: 'no_backend' | 'install_failed',
      part: 'backend' | 'setup',
    ): RunResult => {
      const boot: BootResult = {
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
      };
      return {
        status: 'failed',
        label: STATUS_LABELS.failed,
        causes: [{ part, category, detail: reason }],
        boot,
        prebuild: null,
        backend: { codePorts: [], health: null, crash: null },
        frontend: null,
        seed: null,
        durationMs: 0,
      };
    };

    if (!manifest.backend)
      return save(notRun('No backend was found in the project.', 'no_backend', 'backend'));
    if (!setup.ok)
      return save(
        notRun("The project's dependencies could not be installed.", 'install_failed', 'setup'),
      );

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
          notRun(
            "The project's dependencies could not be installed again for this run.",
            'install_failed',
            'setup',
          ),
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
      runProject({
        evaluationId: ctx.evaluationId,
        manifest,
        read: (f) => tree.read(f),
        files: tree.files,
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
