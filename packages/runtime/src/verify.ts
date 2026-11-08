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
import type { Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';
import { prepareSandbox, runBootLadder, type BootResult } from './boot';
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
import { redact, synth, type RunEnv } from './env';
import { frontendPlan, runFrontend, type FrontendResult } from './frontend';
import { backendCodePorts } from './ports';
import { exitCode, probe, runToEnd, type Launched } from './proc';
import { runSeed, seedPlan, type SeedResult } from './seed';
import { startPlan, type ReadFile } from './start';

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

export async function runVerification(opts: {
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
}): Promise<RunResult> {
  const t0 = Date.now();
  const sb = opts.sandbox;
  const { manifest, read } = opts;
  const timeout = opts.tierTimeoutMs ?? 45_000;
  const windowMs = opts.healthWindowMs ?? 60_000;
  const clean = (t: string) => redact(t, opts.env.values, opts.env.privateKeys);

  await prepareSandbox(sb, opts.env, opts.seed, timeout + 15_000);

  // 1. Backend: build first when the entry is a build output that doesn't exist yet.
  let prebuild: PrebuildResult | null = null;
  const plan = manifest.backend ? await startPlan(manifest, read) : null;
  if (plan && !('error' in plan) && (await read(plan.entry)) === null) {
    let scripts: Record<string, string> = {};
    try {
      scripts =
        (
          JSON.parse((await read(at(plan.dir, 'package.json'))) ?? '{}') as {
            scripts?: Record<string, string>;
          }
        ).scripts ?? {};
    } catch {
      // none
    }
    if (scripts.build) {
      const r = await runToEnd(sb, {
        name: 'backend-build',
        cwd: plan.dir === '.' ? '/work/src' : `/work/src/${plan.dir}`,
        command: 'npm run build',
        mode: 'frontend',
        timeoutMs: 300_000,
      });
      prebuild = {
        why: `${plan.entry} is not in the repository; it is built by the \`build\` script.`,
        command: 'npm run build',
        exitCode: r.code,
        timedOut: r.timedOut,
        durationMs: r.durationMs,
        log: clean(r.log),
      };
      opts.log?.('backend build finished', { code: r.code });
    }
  }
  const codePorts =
    plan && !('error' in plan)
      ? await backendCodePorts(manifest, read, opts.files, plan.entry)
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

  // 2. Seed data.
  let seed: SeedResult | null = null;
  if (manifest.backend && manifest.backend.mongo !== 'none' && opts.mongoVersion && sb.running) {
    const to = boot.mongo.redirects[0]?.to ?? synth.MONGO_URL;
    seed = await runSeed({
      sandbox: sb,
      manifest,
      plan: await seedPlan(manifest, read),
      start: boot.plan,
      database: to.replace(/^.*\//, '') || 'codelens',
      clean,
      log: opts.log,
    });
  }

  // 3. Frontend.
  let frontend: RunResult['frontend'] = null;
  const fplan = sb.running ? await frontendPlan(manifest, read, opts.nodeVersion) : null;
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
    frontend = { ...fr, health: null };
  } else if (manifest.frontend) {
    frontend = {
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

  // 4. Health: both still up (and answering) 60 s after they started.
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

  // 5. Classify.
  const hasFrontend = !!manifest.frontend;
  const status = classify({
    backendTier: manifest.backend ? boot.tier : null,
    backendHealthy: !!backendHealth?.ok,
    hasFrontend,
    frontendHealthy: !!frontend?.health?.ok,
  });
  const causes: RootCause[] = [];
  const first = boot.attempts[0];
  let crash: Crash | null = first ? extractCrash(first.log) : null;
  if (!manifest.backend) {
    causes.push({
      part: 'backend',
      category: 'no_backend',
      detail: 'No backend was found in the project.',
    });
  } else if (boot.tier === 4 || !backendHealth) {
    if (!first) {
      causes.push({ part: 'backend', category: 'no_entry', detail: boot.reason ?? 'Not started.' });
    } else {
      const source = prebuild && prebuild.exitCode !== 0 ? prebuild.log : first.log;
      causes.push({
        part: 'backend',
        ...categorize(source, {
          outcome: first.outcome,
          exitCode: first.exitCode,
          killed: !sb.running,
        }),
      });
    }
  } else if (!backendHealth.ok) {
    crash = backendHealth.crash ?? crash;
    causes.push({
      part: 'backend',
      category: backendHealth.alive ? 'stopped_answering' : 'crashed_after_start',
      detail: backendHealth.alive
        ? `Port ${boot.running?.port} stopped answering.`
        : (backendHealth.crash?.message ?? `Exited with code ${backendHealth.exitCode ?? '?'}.`),
    });
  } else if (boot.tier === 3) {
    const c = first
      ? categorize(first.log, { outcome: first.outcome, exitCode: first.exitCode })
      : null;
    causes.push({
      part: 'backend',
      category: c?.category ?? 'harness_only',
      detail: `Only ran in the CodeLens harness. ${c?.detail ?? ''}`.trim(),
    });
  }
  if (frontend && !frontend.health?.ok) {
    if (frontend.cause) causes.push(frontend.cause);
    else if (frontend.health)
      causes.push({
        part: 'frontend',
        category: frontend.health.alive ? 'stopped_answering' : 'crashed_after_start',
        detail: frontend.health.alive
          ? `Port ${frontend.port} stopped serving HTML.`
          : (frontend.health.crash?.message ??
            `Exited with code ${frontend.health.exitCode ?? '?'}.`),
      });
  }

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
      crash: status === 'running' ? null : crash,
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
