/**
 * Runtime stage (M3a + M4, and the M5 requests): boots the installed project with no .env
 * (synthesised values, the shim, the fallback ladder), seeds data, starts the frontend, checks
 * both stay up for 60 s and classifies the run (Running / Partially running / Failed, with root
 * causes). Then, in the same sandbox, it sends the M5 API requests to the backend that is still
 * running, so the project boots only once; the api_test stage turns the stored results into
 * findings. Evaluator-supplied values are decrypted here, passed only into the sandbox, and
 * redacted from every stored log.
 *
 * The stage always completes: a project that can't run is a result (Tier 4), not an error.
 */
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
  notRunResult,
  runFindings,
  runProject,
  type ProjectRun,
} from '@codelens/runtime';
import type { SetupResult } from '@codelens/setup';
import { ProjectManifestSchema } from '@codelens/shared';
import type { StageContext, StageHandler, StageOutcome } from './pipeline';
import { installProject } from './setup';
import { loadProject, withoutLog } from './source';

type SetupSummary = Omit<SetupResult, 'attempts'>;

/** Boot-tier logs, then the M4 logs (frontend attempts, seed script, backend build). */
async function storeLogs(ctx: StageContext, run: ProjectRun) {
  const boot: Record<number, string> = {};
  for (const a of run.boot.attempts)
    boot[a.tier] = await ctx.storage.putText(ctx.keys.log(`boot-tier${a.tier}.log`), a.log);

  const text: Record<string, string> = {};
  const frontendLog = (run.frontend?.attempts ?? [])
    .map((a) => `### ${a.kind}: ${a.command}  (${a.outcome})\n${a.log}`)
    .join('\n\n');
  if (frontendLog.trim()) text.frontend = frontendLog;
  if (run.seed?.log.trim()) text.seed = run.seed.log;
  if (run.prebuild?.log.trim()) text.prebuild = run.prebuild.log;
  const extra: Record<string, string> = {};
  for (const [name, t] of Object.entries(text))
    extra[name] = await ctx.storage.putText(ctx.keys.log(`run-${name}.log`), t);

  return { boot, extra, text };
}

/** M5: traces (one request per line) and per-route results, read by the api_test stage. */
async function storeApi(ctx: StageContext, run: ProjectRun): Promise<Record<string, string>> {
  if (!run.api) return {};
  const { traces, ...result } = run.api;
  return {
    apiTraces: await ctx.storage.putText(
      ctx.keys.apiTraces,
      traces.map((t) => `${JSON.stringify(t)}\n`).join(''),
    ),
    api: await ctx.storage.putJson(ctx.keys.apiFile('result.json'), result),
  };
}

/** Stores logs and results (logs referenced by key), saves M3a + M4 findings. */
async function save(ctx: StageContext, run: ProjectRun): Promise<StageOutcome> {
  const boot = run.boot;
  const logs = await storeLogs(ctx, run);

  const bootKey = await ctx.storage.putJson(ctx.keys.runtimeFile('boot.json'), {
    ...boot,
    attempts: boot.attempts.map((a) => ({ ...withoutLog(a), logKey: logs.boot[a.tier] })),
  });
  const apiKeys = await storeApi(ctx, run);
  const runKey = await ctx.storage.putJson(ctx.keys.runtimeFile('run.json'), {
    ...run,
    api: undefined, // stored on its own (api/result.json)
    boot: { tier: boot.tier, label: boot.label, reason: boot.reason, resultKey: bootKey },
    prebuild: run.prebuild && { ...withoutLog(run.prebuild), logKey: logs.extra.prebuild },
    frontend: run.frontend && {
      ...run.frontend,
      attempts: run.frontend.attempts.map(withoutLog),
      logKey: logs.extra.frontend,
    },
    seed: run.seed && { ...withoutLog(run.seed), logKey: logs.extra.seed },
  });

  const m3a = bootFindings(boot, { logs: logs.boot, result: bootKey });
  const upTier = boot.running?.tier ?? boot.attempts[0]?.tier;
  const m4 = runFindings(run, {
    result: runKey,
    logs: {
      backend: upTier ? logs.boot[upTier] : undefined,
      frontend: logs.extra.frontend,
      seed: logs.extra.seed,
      prebuild: logs.extra.prebuild,
    },
    logText: {
      backend: upTier ? boot.attempts.find((a) => a.tier === upTier)?.log : undefined,
      ...logs.text,
    },
  });
  await ctx.saveFindings('M3a', m3a.findings);
  await ctx.saveFindings('M4', m4.findings);
  await ctx.saveRunResult(
    run.status,
    run.status === 'running' ? null : (run.causes[0]?.detail ?? null),
  );
  const evidenceKey = await ctx.storage.putJson(ctx.keys.runtimeFile('evidence.json'), [
    ...m3a.evidence,
    ...m4.evidence,
  ]);

  ctx.log.info(
    {
      status: run.status,
      causes: run.causes.map((c) => `${c.part}:${c.category}`),
      tier: boot.tier,
      attempts: boot.attempts.map((a) => `${a.tier}:${a.outcome}`),
      frontend: run.frontend?.mode ?? null,
      seed: run.seed?.source ?? null,
      envKeys: boot.env.length,
      mocks: boot.mocks.length,
      durationMs: run.durationMs,
      api: run.api?.summary ?? null,
    },
    'runtime verification finished',
  );
  return {
    status: 'completed',
    artefacts: { run: runKey, boot: bootKey, evidence: evidenceKey, ...apiKeys },
  };
}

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

    if (!manifest.backend)
      return save(
        ctx,
        notRunResult('No backend was found in the project.', 'no_backend', 'backend'),
      );
    if (!setup.ok)
      return save(
        ctx,
        notRunResult(
          "The project's dependencies could not be installed.",
          'install_failed',
          'setup',
        ),
      );

    const project = await loadProject(ctx, opts.workRoot, manifest);
    // A retry starts clean: drop sandboxes a previous attempt left (the kept volume stays).
    await reapSandboxes(opts.sandbox.docker, { evaluationId: ctx.evaluationId, keepVolumes: true });

    // A re-run with new env values reuses the install result, but its volume is gone by now:
    // install again the same way (same Node version) into this evaluation's volume.
    let volume = setup.volume;
    let node = setup.node as SandboxNodeVersion;
    if (!volume || !(await volumeExists(opts.sandbox, volume))) {
      ctx.log.info('installed volume not found; installing again for this run');
      const again = await installProject(ctx, opts, project);
      if (!again.ok || !again.volume)
        return save(
          ctx,
          notRunResult(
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
        ? await opts.secrets.open(ctx.submission.envSealed)
        : undefined;
    if (ctx.submission.envSealed && !opts.secrets)
      ctx.log.warn('evaluator env values present but ENV_ENCRYPTION_KEY is not set; ignoring them');

    const run = await opts.limiter(() =>
      runProject({
        evaluationId: ctx.evaluationId,
        manifest: project.manifest,
        read: (f) => project.tree.read(f),
        files: project.tree.files,
        config: opts.sandbox,
        volume: volume!,
        node,
        evaluator,
        tierTimeoutMs: opts.tierTimeoutMs,
        log: (msg, data) => ctx.log.info(data ?? {}, msg),
      }),
    );
    return save(ctx, run);
  };
}
