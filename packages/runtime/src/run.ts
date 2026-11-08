/**
 * Boots an already-installed project: a fresh sandbox on the install's volume, with the MongoDB
 * version the project's driver needs, then the fallback ladder. Shared by the worker's runtime
 * stage, the sandbox tests and the benchmark. The volume is kept; the caller removes it.
 */
import { Sandbox, type SandboxConfig, type SandboxNodeVersion } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { runBootLadder, type BootResult } from './boot';
import { buildEnv } from './env';
import { mongoVersionFor, type ReadFile } from './start';
import { runVerification, type RunResult } from './verify';

export async function bootProject(opts: {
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
}): Promise<BootResult> {
  const mongoVersion = await mongoVersionFor(opts.manifest, opts.read);
  const env = buildEnv(opts.manifest, { seed: opts.evaluationId, evaluator: opts.evaluator });
  return Sandbox.run(
    {
      evaluationId: opts.evaluationId,
      nodeVersion: opts.node,
      mongoVersion,
      config: opts.config,
      volume: { name: opts.volume, keep: true },
      limits: { deadlineMs: 15 * 60_000 },
      log: opts.log,
    },
    (sandbox) =>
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

/**
 * M4: boots the backend (fallback ladder), seeds data, starts the frontend, checks both stay up
 * for 60 s and classifies the run, all in one sandbox on the install's volume.
 */
export async function runProject(
  opts: Parameters<typeof bootProject>[0] & {
    files?: readonly string[];
    healthWindowMs?: number;
    frontendTimeoutMs?: number;
  },
): Promise<RunResult> {
  const mongoVersion = await mongoVersionFor(opts.manifest, opts.read);
  const env = buildEnv(opts.manifest, { seed: opts.evaluationId, evaluator: opts.evaluator });
  return Sandbox.run(
    {
      evaluationId: opts.evaluationId,
      nodeVersion: opts.node,
      mongoVersion,
      config: opts.config,
      volume: { name: opts.volume, keep: true },
      // PRD: 30-minute wall clock per run; install already used part of it.
      limits: { deadlineMs: 25 * 60_000 },
      log: opts.log,
    },
    (sandbox) =>
      runVerification({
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
      }),
  );
}
