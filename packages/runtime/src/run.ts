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
