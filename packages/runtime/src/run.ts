/**
 * Boots an already-installed project: a fresh sandbox on the install's volume, with the MongoDB
 * version the project's driver needs, then the fallback ladder. Shared by the worker's runtime
 * stage, the sandbox tests and the benchmark. The volume is kept; the caller removes it.
 */
import {
  Sandbox,
  sandboxCwd,
  type SandboxConfig,
  type SandboxNodeVersion,
} from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { runBootLadder, TIER_LABELS, type BootResult } from './boot';
import { STATUS_LABELS } from './classify';
import { buildEnv, redactEnvValues, synth } from './env';
import { mongoVersionFor, type ReadFile } from './start';
import { apiNotExecuted, runApiTests, type ApiResult } from './api-test';
import type { RootCause } from './classify';
import { runVerification, type RunResult } from './verify';

type ProjectRunOptions = {
  evaluationId: string;
  manifest: ProjectManifest;
  read: ReadFile;
  config: SandboxConfig;
  /** The /work volume the install left (node_modules inside). */
  volume: string;
  node: SandboxNodeVersion;
  /** Evaluator-supplied values (secret: never logged). */
  evaluator?: Record<string, string>;
  tierTimeoutMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};

/** A fresh sandbox on the install's volume, with the env and MongoDB version the project needs. */
async function inProjectSandbox<T>(
  opts: ProjectRunOptions,
  deadlineMs: number,
  fn: (
    sandbox: Sandbox,
    ctx: {
      env: ReturnType<typeof buildEnv>;
      mongoVersion: Awaited<ReturnType<typeof mongoVersionFor>>;
    },
  ) => Promise<T>,
): Promise<T> {
  const mongoVersion = await mongoVersionFor(opts.manifest, opts.read);
  const env = buildEnv(opts.manifest, { seed: opts.evaluationId, evaluator: opts.evaluator });
  return Sandbox.run(
    {
      evaluationId: opts.evaluationId,
      nodeVersion: opts.node,
      mongoVersion,
      config: opts.config,
      volume: { name: opts.volume, keep: true },
      limits: { deadlineMs },
      log: opts.log,
    },
    (sandbox) => fn(sandbox, { env, mongoVersion }),
  );
}

export async function bootProject(opts: ProjectRunOptions): Promise<BootResult> {
  return inProjectSandbox(opts, 15 * 60_000, (sandbox, { env, mongoVersion }) =>
    runBootLadder({
      sandbox,
      manifest: opts.manifest,
      read: opts.read,
      env,
      seed: opts.evaluationId,
      mongoVersion,
      tierTimeoutMs: opts.tierTimeoutMs,
      log: opts.log,
    }),
  );
}

export type ProjectRun = RunResult & {
  /** M5 results; null when API tests were turned off. */
  api: ApiResult | null;
};

/**
 * M4: boots the backend (fallback ladder), seeds data, starts the frontend, checks both stay up
 * for 60 s and classifies the run, all in one sandbox on the install's volume.
 * M5: then tests every extracted route against the backend that is still running.
 */
export async function runProject(
  opts: ProjectRunOptions & {
    files?: readonly string[];
    healthWindowMs?: number;
    frontendTimeoutMs?: number;
    /** False: skip M5. */
    api?: boolean;
    apiBudgetMs?: number;
  },
): Promise<ProjectRun> {
  // PRD: 30-minute wall clock per run; install already used part of it.
  return inProjectSandbox(opts, 25 * 60_000, async (sandbox, { env, mongoVersion }) => {
    const run = await runVerification({
      sandbox,
      manifest: opts.manifest,
      read: opts.read,
      files: opts.files,
      env,
      seed: opts.evaluationId,
      nodeVersion: opts.node,
      mongoVersion,
      tierTimeoutMs: opts.tierTimeoutMs,
      healthWindowMs: opts.healthWindowMs,
      frontendTimeoutMs: opts.frontendTimeoutMs,
      log: opts.log,
    });
    if (opts.api === false) return { ...run, api: null };
    const backend = run.boot.running;
    const alive =
      backend && sandbox.running && (run.backend.health ? run.backend.health.alive : true);
    if (!backend || !alive) {
      const why =
        run.causes.find((c) => c.part === 'backend')?.detail ??
        (sandbox.running ? 'The backend was not running.' : 'The sandbox stopped.');
      return {
        ...run,
        api: await apiNotExecuted(opts.manifest, opts.read, `Backend not running: ${why}`),
      };
    }
    const dir = run.boot.plan?.dir ?? opts.manifest.backend?.dir ?? '.';
    const api = await runApiTests({
      sandbox,
      manifest: opts.manifest,
      read: opts.read,
      running: backend,
      // Where the app's data went: its redirected connection, else the sandbox default.
      mongoUrl:
        opts.manifest.backend?.mongo === 'none'
          ? null
          : (run.boot.mongo.redirects[0]?.to ?? synth.MONGO_URL),
      cwd: sandboxCwd(dir),
      budgetMs: opts.apiBudgetMs,
      clean: (t) => redactEnvValues(t, env.values, env.privateKeys),
      log: opts.log,
    });
    return { ...run, api };
  });
}

/** The result for a project the runtime stage couldn't start at all (no backend, no install). */
export function notRunResult(
  reason: string,
  category: RootCause['category'],
  part: RootCause['part'],
): ProjectRun {
  return {
    status: 'failed',
    label: STATUS_LABELS.failed,
    causes: [{ part, category, detail: reason }],
    boot: {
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
    },
    prebuild: null,
    backend: { codePorts: [], health: null, crash: null },
    frontend: null,
    seed: null,
    durationMs: 0,
    api: null,
  };
}
