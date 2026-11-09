/**
 * M4 runtime verification, in one sandbox (MongoDB is the sandbox's own container):
 *
 *   1. backend    (if its entry is a build output that doesn't exist yet: the build script first)
 *                 then the M3a fallback ladder, with ports from the code tried right away
 *   2. seed       the project's seed script, else a few documents per Mongoose model
 *   3. frontend   per layout (see frontend.ts)
 *   4. health     60 s after each started: still alive, still answering (frontend: HTML)
 *   5. classify   Running / Partially running / Failed, with root causes and crash stacks
 *
 * Every log is kept (evaluator values redacted). The servers are left running for later stages.
 */
import { sandboxCwd, type Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';
import { prepareSandbox, runBootLadder, type BootAttempt, type BootResult } from './boot';
import {
  categorize,
  classify,
  extractCrash,
  STATUS_LABELS,
  type Crash,
  type PartHealth,
  type RootCause,
  type RunStatus,
} from './classify';
import { redactEnvValues, synth, type RunEnv } from './env';
import { frontendPlan, runFrontend, type FrontendResult } from './frontend';
import { backendCodePorts } from './ports';
import { exitCode, probe, runToEnd, type Launched } from './proc';
import { runSeed, seedPlan, type SeedResult } from './seed';
import { startPlan, type ReadFile, type StartPlan } from './start';

export type PrebuildResult = {
  why: string;
  command: string;
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  log: string;
};

export type BackendCheck = {
  port?: number;
  portSource?: string;
  /** Ports found in the code before starting. */
  codePorts: number[];
  /** Start → first HTTP answer, for the tier that came up. */
  startupMs?: number;
  health: PartHealth | null;
  /** Why it failed: the crash of the first tier (or of the running server, if it died later). */
  crash: Crash | null;
};

export type RunResult = {
  status: RunStatus;
  label: string;
  /** Why each part that didn't run failed; empty when Running. */
  causes: RootCause[];
  boot: BootResult;
  prebuild: PrebuildResult | null;
  backend: BackendCheck;
  frontend: (FrontendResult & { health: PartHealth | null }) | null;
  seed: SeedResult | null;
  durationMs: number;
};

const at = (dir: string, file: string) => (dir === '.' ? file : posix.join(dir, file));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Alive and still answering, at least `windowMs` after it started. */
async function checkHealth(
  sb: Sandbox,
  p: Launched & { port: number },
  opts: { windowMs: number; html: boolean },
): Promise<PartHealth> {
  const wait = p.startedAt + opts.windowMs - Date.now();
  if (wait > 0) await sleep(wait);
  const code = await exitCode(sb, p);
  if (code !== null) {
    return {
      ok: false,
      watchedMs: Date.now() - p.startedAt,
      alive: false,
      answering: false,
      exitCode: code,
      crash: extractCrash(await sb.readFile(p.log, 200_000)),
    };
  }
  const v = await probe(sb, p, {
    timeoutMs: 10_000,
    ports: [p.port],
    only: true,
    html: opts.html,
  });
  const answering = v.state === 'up' && (!opts.html || (!!v.html && (v.status ?? 500) < 400));
  return {
    ok: answering,
    watchedMs: Date.now() - p.startedAt,
    alive: true,
    answering,
    status: v.status ?? null,
  };
}

type VerifyOptions = {
  sandbox: Sandbox;
  manifest: ProjectManifest;
  read: ReadFile;
  /** Project files (relative paths), for port detection. */
  files?: readonly string[];
  env: RunEnv;
  seed: string;
  nodeVersion: string;
  mongoVersion?: string | null;
  tierTimeoutMs?: number;
  /** "No crash in the first 60 s". */
  healthWindowMs?: number;
  frontendTimeoutMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};
type Clean = (t: string) => string;

/** Builds the backend first when its entry is a build output that isn't in the repository. */
async function prebuildBackend(
  opts: VerifyOptions,
  plan: StartPlan,
  clean: Clean,
): Promise<PrebuildResult | null> {
  if ((await opts.read(plan.entry)) !== null) return null;
  let scripts: Record<string, string> = {};
  try {
    scripts =
      (
        JSON.parse((await opts.read(at(plan.dir, 'package.json'))) ?? '{}') as {
          scripts?: Record<string, string>;
        }
      ).scripts ?? {};
  } catch {
    // none
  }
  if (!scripts.build) return null;
  const r = await runToEnd(opts.sandbox, {
    name: 'backend-build',
    cwd: sandboxCwd(plan.dir),
    command: 'npm run build',
    mode: 'frontend',
    timeoutMs: 300_000,
  });
  opts.log?.('backend build finished', { code: r.code });
  return {
    why: `${plan.entry} is not in the repository; it is built by the \`build\` script.`,
    command: 'npm run build',
    exitCode: r.code,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
    log: clean(r.log),
  };
}

/** Seeds a few documents per model into the database the backend actually uses. */
async function seedData(opts: VerifyOptions, boot: BootResult, clean: Clean) {
  const { sandbox: sb, manifest } = opts;
  if (!manifest.backend || manifest.backend.mongo === 'none' || !opts.mongoVersion || !sb.running)
    return null;
  const to = boot.mongo.redirects[0]?.to ?? synth.MONGO_URL;
  return runSeed({
    sandbox: sb,
    manifest,
    plan: await seedPlan(manifest, opts.read),
    start: boot.plan,
    database: to.replace(/^.*\//, '') || 'codelens',
    clean,
    log: opts.log,
  });
}

/** Starts the frontend next to the running backend. */
async function startFrontend(
  opts: VerifyOptions,
  boot: BootResult,
  up: BootAttempt | undefined,
): Promise<RunResult['frontend']> {
  const { sandbox: sb, manifest } = opts;
  const fplan = sb.running ? await frontendPlan(manifest, opts.read, opts.nodeVersion) : null;
  if (fplan) {
    const fr = await runFrontend({
      sandbox: sb,
      plan: fplan,
      manifest,
      env: opts.env,
      seed: opts.seed,
      backend: up?.port
        ? { port: up.port, html: !!up.html, startupMs: up.durationMs, running: boot.running }
        : null,
      devTimeoutMs: opts.frontendTimeoutMs,
      log: opts.log,
    });
    return { ...fr, health: null };
  }
  if (!manifest.frontend) return null;
  return {
    dir: manifest.frontend.dir,
    tool: manifest.frontend.tool,
    mode: null,
    attempts: [],
    env: [],
    cause: {
      part: 'frontend',
      category: 'sandbox_limit',
      detail: 'The sandbox stopped before the frontend could start.',
    },
    health: null,
  };
}

/** Both parts still up (and answering) `windowMs` after they started. Sets frontend.health. */
async function checkParts(
  sb: Sandbox,
  boot: BootResult,
  frontend: RunResult['frontend'],
  windowMs: number,
  clean: Clean,
): Promise<PartHealth | null> {
  let backendHealth: PartHealth | null = null;
  if (boot.running && sb.running) {
    backendHealth = await checkHealth(sb, boot.running, { windowMs, html: false });
    // The running tier's full log, including anything printed after it came up.
    const attempt = boot.attempts.find((a) => a.tier === boot.running!.tier);
    if (attempt) attempt.log = clean(await sb.readFile(boot.running.log, 200_000));
    if (backendHealth.crash) backendHealth.crash = scrub(backendHealth.crash, clean);
  }
  if (frontend) {
    if (frontend.mode === 'backend') frontend.health = backendHealth;
    else if (frontend.running && sb.running) {
      frontend.health = await checkHealth(sb, frontend.running, { windowMs, html: true });
      if (frontend.health.crash) frontend.health.crash = scrub(frontend.health.crash, clean);
    }
  }
  return backendHealth;
}

/** Why the backend failed (if it did). */
function backendCause(
  hasBackend: boolean,
  boot: BootResult,
  prebuild: PrebuildResult | null,
  health: PartHealth | null,
  killed: boolean,
): { cause: RootCause | null; crash: Crash | null } {
  const first = boot.attempts[0];
  const crash: Crash | null = first ? extractCrash(first.log) : null;
  if (!hasBackend)
    return {
      cause: {
        part: 'backend',
        category: 'no_backend',
        detail: 'No backend was found in the project.',
      },
      crash,
    };
  if (boot.tier === 4 || !health) {
    if (!first)
      return {
        cause: { part: 'backend', category: 'no_entry', detail: boot.reason ?? 'Not started.' },
        crash,
      };
    const source = prebuild && prebuild.exitCode !== 0 ? prebuild.log : first.log;
    return {
      cause: {
        part: 'backend',
        ...categorize(source, { outcome: first.outcome, exitCode: first.exitCode, killed }),
      },
      crash,
    };
  }
  if (!health.ok)
    return {
      cause: {
        part: 'backend',
        category: health.alive ? 'stopped_answering' : 'crashed_after_start',
        detail: health.alive
          ? `Port ${boot.running?.port} stopped answering.`
          : (health.crash?.message ?? `Exited with code ${health.exitCode ?? '?'}.`),
      },
      crash: health.crash ?? crash,
    };
  if (boot.tier === 3) {
    const c = first
      ? categorize(first.log, { outcome: first.outcome, exitCode: first.exitCode })
      : null;
    return {
      cause: {
        part: 'backend',
        category: c?.category ?? 'harness_only',
        detail: `Only ran in the CodeLens harness. ${c?.detail ?? ''}`.trim(),
      },
      crash,
    };
  }
  return { cause: null, crash };
}

/** Why the frontend failed (if it did). */
function frontendCauseOf(frontend: RunResult['frontend']): RootCause | null {
  if (!frontend || frontend.health?.ok) return null;
  if (frontend.cause) return frontend.cause;
  if (!frontend.health) return null;
  return {
    part: 'frontend',
    category: frontend.health.alive ? 'stopped_answering' : 'crashed_after_start',
    detail: frontend.health.alive
      ? `Port ${frontend.port} stopped serving HTML.`
      : (frontend.health.crash?.message ?? `Exited with code ${frontend.health.exitCode ?? '?'}.`),
  };
}

/**
 * M4 in one sandbox: build the backend if needed, boot it (fallback ladder), seed data, start
 * the frontend, check both stay up for the health window, and classify the run.
 */
export async function runVerification(opts: VerifyOptions): Promise<RunResult> {
  const t0 = Date.now();
  const sb = opts.sandbox;
  const { manifest, read } = opts;
  const timeout = opts.tierTimeoutMs ?? 45_000;
  const clean: Clean = (t) => redactEnvValues(t, opts.env.values, opts.env.privateKeys);

  await prepareSandbox(sb, opts.env, opts.seed, timeout + 15_000);

  // 1. Backend (built first when needed).
  const plan = manifest.backend ? await startPlan(manifest, read) : null;
  const startable = plan && !('error' in plan) ? plan : null;
  const prebuild = startable ? await prebuildBackend(opts, startable, clean) : null;
  const codePorts = startable
    ? await backendCodePorts(manifest, read, opts.files, startable.entry)
    : [];
  const boot = await runBootLadder({
    sandbox: sb,
    manifest,
    read,
    env: opts.env,
    seed: opts.seed,
    mongoVersion: opts.mongoVersion,
    tierTimeoutMs: timeout,
    codePorts,
    prepared: true,
    log: opts.log,
  });
  const up = boot.attempts.find((a) => a.outcome === 'up');

  // 2. Seed data. 3. Frontend. 4. Health.
  const seed = await seedData(opts, boot, clean);
  const frontend = await startFrontend(opts, boot, up);
  const backendHealth = await checkParts(sb, boot, frontend, opts.healthWindowMs ?? 60_000, clean);

  // 5. Classify.
  const status = classify({
    backendTier: manifest.backend ? boot.tier : null,
    backendHealthy: !!backendHealth?.ok,
    hasFrontend: !!manifest.frontend,
    frontendHealthy: !!frontend?.health?.ok,
  });
  const be = backendCause(!!manifest.backend, boot, prebuild, backendHealth, !sb.running);
  const causes = [be.cause, frontendCauseOf(frontend)].filter((c): c is RootCause => !!c);

  return {
    status,
    label: STATUS_LABELS[status],
    causes,
    boot,
    prebuild,
    backend: {
      port: up?.port,
      portSource: up?.portSource,
      codePorts,
      startupMs: up?.durationMs,
      health: backendHealth,
      crash: status === 'running' ? null : be.crash,
    },
    frontend,
    seed,
    durationMs: Date.now() - t0,
  };
}

const scrub = (c: Crash, clean: (t: string) => string): Crash => ({
  message: c.message ? clean(c.message) : null,
  stack: c.stack.map(clean),
  tail: c.tail.map(clean),
});
