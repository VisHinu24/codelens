/**
 * M3 install ladder, run inside a fresh gVisor sandbox per Node version:
 *
 *   for each Node version (detected first, then up to two alternatives):
 *     for each install target (folder):
 *       lockfile install → plain install → relaxed peer deps   (stop early if the next rung can't help)
 *     all targets OK? keep this sandbox's volume (node_modules) for the runtime stage and stop.
 *     otherwise try another Node version only if the failures are ones Node could fix.
 *
 * Every attempt is recorded with its command, exit code, duration, failure category and log.
 */
import { majorsForRange } from '@codelens/analyzers';
import {
  removeVolume,
  Sandbox,
  sandboxCwd,
  summariseWatch,
  type SandboxConfig,
  type SandboxNodeVersion,
  type WatchEvent,
  type WatchSummary,
} from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { classifyFailure, NODE_MIGHT_FIX, STOPS_LADDER, type FailureCategory } from './classify';
import {
  INSTALL_ENV,
  planInstall,
  stepsFor,
  yarnLockToProxy,
  type InstallTarget,
  type Rung,
} from './plan';

const NODES: SandboxNodeVersion[] = ['16', '18', '20', '22'];

export type InstallAttempt = {
  index: number;
  target: string;
  pm: InstallTarget['pm'];
  rung: Rung;
  node: SandboxNodeVersion;
  command: string;
  exitCode: number | null;
  durationMs: number;
  ok: boolean;
  failure?: FailureCategory;
  killed?: string;
  /** stdout + stderr (tail). */
  log: string;
};

export type TargetResult = {
  dir: string;
  pm: InstallTarget['pm'];
  lockfile: string | null;
  ok: boolean;
  /** The rung that worked; `alt_node` when it only worked on another Node version. */
  rung?: Rung | 'alt_node';
  failure?: FailureCategory;
};

/** A bounded fix proposed after the ladder fails (P1 AI setup agent plugs in here, Phase 9). */
export type SetupFix = {
  target: string;
  description: string;
  /** One install-style command to retry with; anything else is refused. */
  command: string;
  source: 'ai' | 'rule';
};
export type SetupFixer = (ctx: {
  target: InstallTarget;
  failure: FailureCategory;
  logTail: string;
  manifest: ProjectManifest;
}) => Promise<Omit<SetupFix, 'target'> | null>;

/** Only package-manager install commands may be applied as fixes. */
const SAFE_FIX = /^(npm (ci|install|i)|yarn( install)?|pnpm (install|i))(\s+[@\w./:=-]+)*$/;

export type SetupResult = {
  ok: boolean;
  /** Node version detected by ingest, and the one that was finally used. */
  nodeDetected: SandboxNodeVersion;
  node: SandboxNodeVersion;
  targets: TargetResult[];
  attempts: InstallAttempt[];
  fixes: Array<SetupFix & { worked: boolean }>;
  /** First failing target's category, if any. */
  failure?: { target: string; category: FailureCategory };
  /** What install scripts tried to do (network, files outside the project, download tools). */
  watch: WatchSummary;
  /** Volume holding the installed project for later stages, or null if nothing installed. */
  volume: string | null;
  durationMs: number;
};

/**
 * The Node range an install failure says it needs, e.g. npm's `Required: {"node":"16.x"}`,
 * yarn's `Expected version "16.x"`, pnpm's `Expected version: >=18`.
 */
export function requiredNodeFromLogs(logs: string[]): string | undefined {
  for (const log of logs) {
    const npm = log.match(/Required:\s*(\{[^}\n]*\})/);
    if (npm) {
      try {
        const node = (JSON.parse(npm[1]!) as { node?: string }).node;
        if (node) return node;
      } catch {
        /* not JSON */
      }
    }
    const other = log.match(/Expected version:?\s*"?([^"\n]+?)"?(?:\.\s|\s*Got|\n|$)/);
    if (other) return other[1]!.trim();
  }
  return undefined;
}

/** First `engines.node` declared by an install target's package.json. */
async function enginesFromPackages(projectDir: string, targets: InstallTarget[]) {
  for (const t of targets) {
    try {
      const pkg = JSON.parse(await readFile(join(projectDir, t.dir, 'package.json'), 'utf8')) as {
        engines?: { node?: string };
      };
      if (pkg.engines?.node) return pkg.engines.node;
    } catch {
      /* unreadable package.json */
    }
  }
  return undefined;
}

/** Other Node versions worth trying: ones the project's engines range allows first, then nearest (older first). */
export function nodeAlternatives(
  detected: SandboxNodeVersion,
  requested?: string,
  max = 2,
): SandboxNodeVersion[] {
  const allowed = requested ? (majorsForRange(requested) ?? []).map(String) : [];
  const d = Number(detected);
  return NODES.filter((v) => v !== detected)
    .sort((a, b) => {
      const ra = allowed.includes(a) ? 0 : 1;
      const rb = allowed.includes(b) ? 0 : 1;
      if (ra !== rb) return ra - rb;
      const da = Math.abs(Number(a) - d);
      const db = Math.abs(Number(b) - d);
      return da !== db ? da - db : Number(a) - Number(b);
    })
    .slice(0, max);
}

export type RunInstallOptions = {
  evaluationId: string;
  manifest: ProjectManifest;
  /** Local folder with the project source (streamed into the sandbox). */
  projectDir: string;
  /** Project file list (relative paths), to find lockfiles. */
  files: ReadonlySet<string>;
  config: SandboxConfig;
  /** Base name for the kept volume; the Node version is appended. */
  volumeName: string;
  /** Total time for the whole ladder. */
  budgetMs?: number;
  fixer?: SetupFixer;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};

/** State shared by every step of one install: the time budget and what has happened so far. */
type InstallRun = {
  opts: RunInstallOptions;
  remaining: () => number;
  attempts: InstallAttempt[];
  fixes: SetupResult['fixes'];
};
type InstallEnv = Record<string, string>;
type Outcome = { node: SandboxNodeVersion; targets: TargetResult[]; volume: string };

const stepTimeout = (run: InstallRun) => Math.min(10 * 60_000, Math.max(30_000, run.remaining()));

/** Climbs the escalation ladder for one folder until a step installs it (or none can). */
async function installTarget(
  sb: Sandbox,
  run: InstallRun,
  target: InstallTarget,
  node: { version: SandboxNodeVersion; index: number },
  env: InstallEnv,
): Promise<TargetResult> {
  // On another Node version the lockfile rung already failed once; start at plain.
  const steps = stepsFor(target).filter((s) => node.index === 0 || s.rung !== 'lockfile');
  const cwd = sandboxCwd(target.dir);
  let result: TargetResult = {
    dir: target.dir,
    pm: target.pm,
    lockfile: target.lockfile,
    ok: false,
  };

  for (const [i, step] of steps.entries()) {
    if (!sb.running || run.remaining() < 30_000) break;
    if (i > 0)
      await sb.exec('find . -name node_modules -type d -prune -exec rm -rf {} +', {
        cwd,
        timeoutMs: 120_000,
      });
    const res = await sb.exec(step.command, {
      cwd,
      env: { ...env, ...step.env },
      timeoutMs: stepTimeout(run),
    });
    const log = `$ ${step.command}\n${res.stdout}\n${res.stderr}`;
    const ok = res.exitCode === 0;
    const failure = ok ? undefined : classifyFailure(log, res.exitCode, res.killed);
    run.attempts.push({
      index: run.attempts.length,
      target: target.dir,
      pm: target.pm,
      rung: step.rung,
      node: node.version,
      command: step.command,
      exitCode: res.exitCode,
      durationMs: res.durationMs,
      ok,
      failure,
      killed: res.killed,
      log,
    });
    run.opts.log?.('install attempt', {
      target: target.dir,
      rung: step.rung,
      node: node.version,
      ok,
      failure,
      ms: res.durationMs,
    });
    if (ok)
      return {
        ...result,
        ok: true,
        rung: node.index === 0 ? step.rung : 'alt_node',
        failure: undefined,
      };
    result = { ...result, failure };
    // Lockfile rung failures always get a plain retry; later rungs stop when they can't help.
    if (step.rung !== 'lockfile' && failure && STOPS_LADDER.has(failure)) break;
  }
  return result;
}

/** P1: a bounded fix (AI setup agent in Phase 9) gets one retry; only install commands run. */
async function tryFix(
  sb: Sandbox,
  run: InstallRun,
  target: InstallTarget,
  result: TargetResult,
  node: SandboxNodeVersion,
  env: InstallEnv,
): Promise<TargetResult> {
  const { fixer } = run.opts;
  if (!fixer || !result.failure) return result;
  const last = run.attempts.filter((a) => a.target === target.dir).at(-1);
  const fix = await fixer({
    target,
    failure: result.failure,
    logTail: last?.log.slice(-8000) ?? '',
    manifest: run.opts.manifest,
  });
  if (!fix) return result;
  if (!SAFE_FIX.test(fix.command.trim())) {
    run.fixes.push({
      ...fix,
      target: target.dir,
      worked: false,
      description: `${fix.description} (refused: not an install command)`,
    });
    return result;
  }
  const res = await sb.exec(fix.command, {
    cwd: sandboxCwd(target.dir),
    env,
    timeoutMs: stepTimeout(run),
  });
  const worked = res.exitCode === 0;
  run.fixes.push({ ...fix, target: target.dir, worked });
  run.attempts.push({
    index: run.attempts.length,
    target: target.dir,
    pm: target.pm,
    rung: 'plain',
    node,
    command: fix.command,
    exitCode: res.exitCode,
    durationMs: res.durationMs,
    ok: worked,
    failure: worked
      ? undefined
      : classifyFailure(`${res.stdout}\n${res.stderr}`, res.exitCode, res.killed),
    killed: res.killed,
    log: `$ ${fix.command}   # ${fix.source} fix: ${fix.description}\n${res.stdout}\n${res.stderr}`,
  });
  return worked ? { ...result, ok: true, rung: 'plain', failure: undefined } : result;
}

/** Installs every folder on one Node version, in a fresh sandbox on its own volume. */
async function installOnNode(
  run: InstallRun,
  targets: InstallTarget[],
  node: { version: SandboxNodeVersion; index: number },
  events: WatchEvent[],
): Promise<Outcome> {
  const { opts } = run;
  const volume = `${opts.volumeName}-n${node.version}`;
  const results: TargetResult[] = [];
  await Sandbox.run(
    {
      evaluationId: opts.evaluationId,
      nodeVersion: node.version,
      config: opts.config,
      volume: { name: volume, keep: true },
      limits: { deadlineMs: run.remaining() + 60_000 },
      log: opts.log,
    },
    async (sb) => {
      await sb.copyIn(opts.projectDir);
      const env = { ...(await sb.allowInstallNetwork()), ...INSTALL_ENV };
      // yarn classic downloads from the URLs written in yarn.lock, ignoring the registry setting.
      // Point them at the npm proxy (only the host changes; versions and hashes stay the same).
      for (const t of targets) {
        if (t.pm === 'yarn_classic' && t.lockfile)
          await sb.exec(yarnLockToProxy(t.lockfile, env.npm_config_registry), {
            timeoutMs: 60_000,
          });
      }
      for (const target of targets) {
        let result = await installTarget(sb, run, target, node, env);
        if (!result.ok && node.index === 0 && sb.running)
          result = await tryFix(sb, run, target, result, node.version, env);
        results.push(result);
      }
      events.push(...(await sb.watchEvents()));
      await sb.blockNetwork();
    },
  );
  return { node: node.version, targets: results, volume };
}

/** Other Node versions worth trying, from what the failure logs and package.json files require. */
async function alternativeNodes(
  run: InstallRun,
  targets: InstallTarget[],
  detected: SandboxNodeVersion,
) {
  const { opts } = run;
  const required =
    requiredNodeFromLogs(run.attempts.filter((a) => !a.ok).map((a) => a.log)) ??
    (await enginesFromPackages(opts.projectDir, targets)) ??
    (opts.manifest.node.source === 'engines' ? opts.manifest.node.requested : undefined);
  const next = nodeAlternatives(detected, required);
  opts.log?.('trying other Node versions', { required: required ?? null, next });
  return next;
}

/** Keeps the best attempt's volume (most folders installed; the latest on a tie), drops the rest. */
async function keepBestVolume(config: SandboxConfig, outcomes: Outcome[]) {
  const best = [...outcomes].sort(
    (a, b) => b.targets.filter((t) => t.ok).length - a.targets.filter((t) => t.ok).length,
  )[0];
  for (const o of outcomes) if (o !== best) await removeVolume(config, o.volume);
  const anyInstalled = !!best && best.targets.some((t) => t.ok);
  if (best && !anyInstalled) await removeVolume(config, best.volume);
  return { best, volume: anyInstalled ? best!.volume : null };
}

/**
 * Installs the project's dependencies in the sandbox: per folder, an escalation ladder of
 * install commands; then, if a Node version mismatch is the likely cause, other Node versions.
 */
export async function runInstall(opts: RunInstallOptions): Promise<SetupResult> {
  const started = Date.now();
  const budget = opts.budgetMs ?? 20 * 60_000;
  const run: InstallRun = {
    opts,
    remaining: () => budget - (Date.now() - started),
    attempts: [],
    fixes: [],
  };
  const targets = planInstall(opts.manifest, opts.files);
  const detected = opts.manifest.node.version as SandboxNodeVersion;
  const events: WatchEvent[] = [];
  const outcomes: Outcome[] = [];

  if (targets.length === 0) {
    return {
      ok: false,
      nodeDetected: detected,
      node: detected,
      targets: [],
      attempts: run.attempts,
      fixes: run.fixes,
      failure: { target: '.', category: 'invalid_package_json' },
      watch: summariseWatch([]),
      volume: null,
      durationMs: 0,
    };
  }

  // Alternatives are chosen after the first try, using what the failure logs say is required.
  const nodes: SandboxNodeVersion[] = [detected];
  for (const [index, version] of nodes.entries()) {
    if (run.remaining() < 60_000) break;
    const outcome = await installOnNode(run, targets, { version, index }, events);
    outcomes.push(outcome);
    if (outcome.targets.every((r) => r.ok)) break;
    const failures = outcome.targets.filter((r) => !r.ok).map((r) => r.failure);
    if (!failures.some((f) => f && NODE_MIGHT_FIX.has(f))) break; // another Node version won't help
    if (index === 0) nodes.push(...(await alternativeNodes(run, targets, detected)));
  }

  const { best, volume } = await keepBestVolume(opts.config, outcomes);
  const finalTargets: TargetResult[] =
    best?.targets ??
    targets.map((t) => ({
      dir: t.dir,
      pm: t.pm,
      lockfile: t.lockfile,
      ok: false,
      failure: 'timeout' as const,
    }));
  const firstFail = finalTargets.find((t) => !t.ok);
  return {
    ok: finalTargets.length > 0 && finalTargets.every((t) => t.ok),
    nodeDetected: detected,
    node: best?.node ?? detected,
    targets: finalTargets,
    attempts: run.attempts,
    fixes: run.fixes,
    failure: firstFail
      ? { target: firstFail.dir, category: firstFail.failure ?? 'unknown' }
      : undefined,
    watch: summariseWatch(events),
    volume,
    durationMs: Date.now() - started,
  };
}
