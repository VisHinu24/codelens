import { DockerCli } from './docker';

/** PRD per-run limits. */
export type SandboxLimits = {
  cpus: number;
  memoryMb: number;
  /** Max processes/threads in the app container (stops fork bombs). */
  pids: number;
  /** Max size of /work (project + node_modules + caches). */
  diskMb: number;
  /** Wall clock for the whole sandbox, from creation to teardown. */
  deadlineMs: number;
};

export const DEFAULT_LIMITS: SandboxLimits = {
  cpus: 2,
  memoryMb: 4096,
  pids: 512,
  diskMb: 10 * 1024,
  deadlineMs: 30 * 60 * 1000,
};

export const NODE_VERSIONS = ['16', '18', '20', '22'] as const;
export const MONGO_VERSIONS = ['5.0', '6.0', '7.0'] as const;
export type SandboxNodeVersion = (typeof NODE_VERSIONS)[number];
export type SandboxMongoVersion = (typeof MONGO_VERSIONS)[number];

export const IMAGES = {
  node: (v: SandboxNodeVersion) => `codelens/sandbox-node:${v}`,
  mongo: (v: SandboxMongoVersion) => `mongo:${v}`,
  proxy: 'codelens/npm-proxy:1',
};

export const PROXY = {
  container: 'codelens-npm-proxy',
  network: 'codelens-egress',
  volume: 'codelens-npm-cache',
  /** Name sandboxes use to reach it. */
  alias: 'npm-proxy',
  port: 4873,
};

export type SandboxConfig = {
  docker: DockerCli;
  /** 'runsc' = gVisor (Linux hosts). Undefined = Docker's default runtime (dev only). */
  runtime?: string;
  limits: SandboxLimits;
};

export function sandboxConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): SandboxConfig {
  const runtime =
    env.SANDBOX_RUNTIME && env.SANDBOX_RUNTIME !== 'runc' ? env.SANDBOX_RUNTIME : undefined;
  return {
    docker: DockerCli.fromString(env.SANDBOX_DOCKER || 'docker'),
    runtime,
    limits: {
      ...DEFAULT_LIMITS,
      ...(env.SANDBOX_DEADLINE_MS ? { deadlineMs: Number(env.SANDBOX_DEADLINE_MS) } : {}),
    },
  };
}
