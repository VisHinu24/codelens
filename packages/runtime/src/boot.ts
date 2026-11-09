/**
 * M3a fallback ladder: start the backend inside an already-installed sandbox, stepping down
 * until its routes can be called.
 *
 *   Tier 1  Full boot     synthesised env + shim (env defaults, Mongo redirect)   → Verified
 *   Tier 2  Guarded boot  + mocked third-party services, startup exits blocked    → Verified (mocked services)
 *   Tier 3  Harness       the project's Express app (or its routers) served in-process → Verified in harness
 *   Tier 4  Static only   nothing could be served                                 → Not executed (reason)
 *
 * The sandbox has no route to the internet at this point; MongoDB is the sandbox's own.
 * Evaluator-supplied values reach the app through a private file, never a command line, and are
 * redacted from every log this returns.
 */
import { SANDBOX_SRC, sandboxCwd, type Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { PORTS, redactEnvValues, toShellEnv, type EnvEntry, type RunEnv } from './env';
import { SANDBOX_SHIM_DIR, SHIM_DIR } from './paths';
import { ENV_FILE, killGroup, launch, parseLines, probe, type Launched } from './proc';
import { harnessRouters, startPlan, type ReadFile, type StartPlan } from './start';

export type Tier = 1 | 2 | 3 | 4;
export const TIER_LABELS: Record<Tier, string> = {
  1: 'Verified',
  2: 'Verified (mocked services)',
  3: 'Verified in harness',
  4: 'Not executed',
};
const MODES = { 1: 'boot', 2: 'guarded', 3: 'harness' } as const;

export type HarnessInfo = {
  mode: 'app' | 'routers' | null;
  routes: number;
  port: number | null;
  entryError: string | null;
  mounted: Array<{ file: string; prefix: string; routes: number }>;
  routerErrors: Array<{ file: string; error: string }>;
};

export type BootAttempt = {
  tier: 1 | 2 | 3;
  command: string;
  outcome: 'up' | 'exited' | 'timeout';
  port?: number;
  /** How the port was found: the server's listen call, its log output, the code, or a guess. */
  portSource?: 'listen' | 'log' | 'code' | 'fallback';
  /** `GET /` returned an HTML page (e.g. an Express app serving the built frontend). */
  html?: boolean;
  /** Status of `GET /` (any status means the server answered); null when it accepted but didn't reply. */
  httpStatus?: number | null;
  exitCode?: number | null;
  durationMs: number;
  /** App stdout + stderr (evaluator values redacted). */
  log: string;
  harness?: HarnessInfo;
};

export type MockCall = { service: string; host: string; method: string; path: string };

export type BootResult = {
  tier: Tier;
  label: string;
  /** Tier 4: why nothing ran. Tiers 2–3: why the tier above failed. */
  reason?: string;
  plan: StartPlan | null;
  /** The running server (left running for later stages in the same sandbox). */
  running?: Launched & { port: number; tier: 1 | 2 | 3 };
  attempts: BootAttempt[];
  /** Every value the app saw that wasn't real: chosen up front, found at runtime, or supplied. */
  env: EnvEntry[];
  mocks: Array<MockCall & { count: number }>;
  exitsBlocked: Array<{ code: number | null; where: string }>;
  uncaught: string[];
  mongo: { version: string | null; redirects: Array<{ from: string; to: string }> };
  durationMs: number;
};

const tierName = (tier: 1 | 2 | 3) => `backend-${tier}`;

/** Copies the shim files in and writes the private env file every process starts with. */
export async function prepareSandbox(
  sb: Sandbox,
  env: RunEnv,
  seed: string,
  startupMs: number,
): Promise<void> {
  await sb.copyDir(SHIM_DIR, SANDBOX_SHIM_DIR);
  await sb.writeFile(
    ENV_FILE,
    toShellEnv({
      ...env.values,
      CODELENS_SHIM_SEED: seed,
      CODELENS_MOCK_PORT: String(PORTS.mock),
      CODELENS_MOCK_LOG: '/tmp/.codelens-mocks.log',
      CODELENS_PRIVATE_KEYS: env.privateKeys.join(','),
      CODELENS_STARTUP_MS: String(startupMs),
    }) + '\n',
  );
}

/** The most telling line of a crash log, e.g. "Error: Cannot find module 'x'". */
export function crashLine(log: string): string | null {
  const lines = log.split('\n').map((l) => l.trim());
  const patterns = [
    /^(\w*Error|Error \[\w+\]):.+/,
    /Cannot find module|SyntaxError|ReferenceError|TypeError|is not defined|EADDRINUSE|ECONNREFUSED|MongooseServerSelectionError|MongoNetworkError/,
    /error/i,
  ];
  for (const re of patterns) {
    const hit = lines.find((l) => re.test(l) && !l.startsWith('at '));
    if (hit) return hit.slice(0, 300);
  }
  return null;
}

export function failureReason(attempts: BootAttempt[]): string {
  const a = attempts.find((x) => x.tier === 1) ?? attempts[0];
  if (!a) return 'The backend was not started.';
  const line = crashLine(a.log);
  if (a.outcome === 'exited')
    return `The server exited at startup (code ${a.exitCode ?? '?'})${line ? `: ${line}` : '.'}`;
  return `The server didn't answer HTTP within the time limit${line ? ` (last error: ${line})` : '.'}`;
}

type BootOptions = {
  sandbox: Sandbox;
  manifest: ProjectManifest;
  read: ReadFile;
  env: RunEnv;
  seed: string;
  mongoVersion?: string | null;
  /** Per tier, waiting for the server to answer. */
  tierTimeoutMs?: number;
  /** Ports found in the backend's code, probed right away. */
  codePorts?: number[];
  /** The caller already ran `prepareSandbox`. */
  prepared?: boolean;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};

type ShimEvent = {
  ev: string;
  key?: string;
  type?: EnvEntry['type'];
  value?: string;
  code?: number | null;
  where?: string;
  message?: string;
  from?: string;
  to?: string;
  service?: string;
  method?: string;
};

const HARNESS_RESULT = '/tmp/.codelens-harness.json';

/** Tiers 2 and 3 answer outgoing calls to third-party services with this mock server. */
async function startMockServer(sb: Sandbox) {
  await sb.exec(
    `NODE_OPTIONS= setsid node ${SANDBOX_SHIM_DIR}/mock-server.cjs > /tmp/.codelens-mock.out 2>&1 < /dev/null &`,
    {
      env: {
        CODELENS_MOCK_PORT: String(PORTS.mock),
        CODELENS_MOCK_LOG: '/tmp/.codelens-mocks.log',
      },
      timeoutMs: 30_000,
    },
  );
}

/** Tiers 1–2 run the project's own start command; tier 3 runs it through the harness. */
function tierCommand(
  plan: StartPlan,
  tier: 1 | 2 | 3,
  routers: Array<{ file: string; prefix: string }>,
): { command: string; extra: Record<string, string> } {
  if (tier !== 3) return { command: plan.command, extra: {} };
  const harness = `${SANDBOX_SHIM_DIR}/harness.cjs`;
  const command =
    plan.how === 'tsx'
      ? `npx --no tsx ${harness}`
      : plan.how === 'ts-node'
        ? `TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register ${harness}`
        : `node ${harness}`;
  return {
    command,
    extra: {
      CODELENS_HARNESS_ENTRY: `${SANDBOX_SRC}/${plan.entry}`,
      CODELENS_HARNESS_ROUTERS: JSON.stringify(routers),
      CODELENS_HARNESS_PORT: String(PORTS.harness),
      CODELENS_HARNESS_RESULT: HARNESS_RESULT,
      CODELENS_EXIT_FILE: `/tmp/.codelens-exit-${tierName(tier)}`,
    },
  };
}

/** What the harness wrote about the entry file and routers (tier 3). */
async function readHarness(sb: Sandbox, clean: (t: string) => string) {
  const h = (await sb.readFile(HARNESS_RESULT, 200_000)).trim();
  if (!h) return undefined;
  try {
    const info = JSON.parse(h) as HarnessInfo;
    if (info.entryError) info.entryError = clean(info.entryError);
    return info;
  } catch {
    return undefined; // a half-written file
  }
}

/** Starts one tier and waits for it to answer HTTP (or exit, or time out). */
async function runTier(
  opts: BootOptions,
  plan: StartPlan,
  tier: 1 | 2 | 3,
  ctx: {
    routers: Array<{ file: string; prefix: string }>;
    timeout: number;
    clean: (t: string) => string;
  },
) {
  const sb = opts.sandbox;
  const { command, extra } = tierCommand(plan, tier, ctx.routers);
  const t0 = Date.now();
  const launched = await launch(sb, {
    name: tierName(tier),
    cwd: sandboxCwd(plan.dir),
    command,
    mode: MODES[tier],
    env: extra,
  });
  opts.log?.('boot attempt started', { tier, command, pid: launched.pid });
  const verdict = await probe(sb, launched, {
    timeoutMs: ctx.timeout,
    ports: tier === 3 ? [PORTS.harness] : opts.codePorts,
    ignore: [PORTS.mock],
    portEnv: opts.env.values.PORT ?? String(PORTS.backend),
  });

  const attempt: BootAttempt = {
    tier,
    command: tier === 3 ? `${command}  # entry: ${plan.entry}` : command,
    outcome: verdict.state,
    durationMs: Date.now() - t0,
    log: '',
    ...(verdict.state === 'up'
      ? {
          port: verdict.port,
          httpStatus: verdict.status ?? null,
          portSource: verdict.source,
          html: verdict.html ?? false,
        }
      : {}),
    ...(verdict.state === 'exited' ? { exitCode: verdict.code ?? null } : {}),
  };
  if (tier === 3) {
    const info = await readHarness(sb, ctx.clean);
    if (info) attempt.harness = info;
  }
  attempt.log = ctx.clean(await sb.readFile(launched.log, 200_000));
  opts.log?.('boot attempt finished', {
    tier,
    outcome: attempt.outcome,
    port: attempt.port,
    ms: attempt.durationMs,
  });
  return { attempt, launched, port: verdict.state === 'up' ? verdict.port : undefined };
}

/** What the shim saw across all tiers: env keys read, blocked exits, crashes, MongoDB redirects. */
async function collectShimEvents(sb: Sandbox, result: BootResult, clean: (t: string) => string) {
  const events: ShimEvent[] = [];
  for (const tier of [1, 2, 3] as const) {
    events.push(
      ...parseLines<ShimEvent>(await sb.readFile(`/tmp/.codelens-shim-${tierName(tier)}.log`)),
    );
  }
  const known = new Set(result.env.map((e) => e.key));
  for (const e of events) {
    if (e.ev === 'env' && e.key && !known.has(e.key)) {
      known.add(e.key);
      result.env.push({ key: e.key, type: e.type ?? 'string', source: 'runtime', value: e.value });
    } else if (e.ev === 'exit_blocked' && result.exitsBlocked.length < 20) {
      result.exitsBlocked.push({ code: e.code ?? null, where: e.where ?? '' });
    } else if (
      (e.ev === 'uncaught' || e.ev === 'unhandled_rejection') &&
      result.uncaught.length < 20
    ) {
      result.uncaught.push(clean(e.message ?? ''));
    } else if (e.ev === 'mongo_redirect' && e.from && e.to) {
      if (!result.mongo.redirects.some((r) => r.from === e.from))
        result.mongo.redirects.push({ from: clean(e.from), to: e.to });
    }
  }
  return events;
}

/** Calls the mock server and the shim's mail mock answered, counted per endpoint. */
async function collectMocks(sb: Sandbox, events: ShimEvent[]) {
  const calls = [
    ...parseLines<MockCall>(await sb.readFile('/tmp/.codelens-mocks.log')),
    ...events
      .filter((e) => e.ev === 'mock')
      .map((e) => ({
        service: e.service ?? 'other',
        host: 'smtp',
        method: e.method ?? '',
        path: '',
      })),
  ];
  const counted = new Map<string, MockCall & { count: number }>();
  for (const c of calls) {
    const k = `${c.service} ${c.method} ${c.host}${c.path}`;
    const hit = counted.get(k);
    if (hit) hit.count++;
    else
      counted.set(k, {
        service: c.service,
        host: c.host,
        method: c.method,
        path: c.path,
        count: 1,
      });
  }
  return [...counted.values()].slice(0, 100);
}

/**
 * Starts the backend, escalating until it answers HTTP: tier 1 as is (synthesised env, shim),
 * tier 2 with third-party calls mocked, tier 3 through the harness that mounts the routers.
 */
export async function runBootLadder(opts: BootOptions): Promise<BootResult> {
  const started = Date.now();
  const sb = opts.sandbox;
  const timeout = opts.tierTimeoutMs ?? 45_000;
  const clean = (text: string) => redactEnvValues(text, opts.env.values, opts.env.privateKeys);
  const result: BootResult = {
    tier: 4,
    label: TIER_LABELS[4],
    plan: null,
    attempts: [],
    env: [...opts.env.entries],
    mocks: [],
    exitsBlocked: [],
    uncaught: [],
    mongo: { version: opts.mongoVersion ?? null, redirects: [] },
    durationMs: 0,
  };
  const finish = () => {
    result.durationMs = Date.now() - started;
    return result;
  };

  const plan = await startPlan(opts.manifest, opts.read);
  if ('error' in plan) {
    result.reason = plan.error;
    return finish();
  }
  result.plan = plan;
  const routers = (await harnessRouters(opts.manifest, opts.read, plan.entry)).map((r) => ({
    file: `${SANDBOX_SRC}/${r.file}`,
    prefix: r.prefix,
  }));
  if (!opts.prepared) await prepareSandbox(sb, opts.env, opts.seed, timeout + 15_000);

  for (const tier of [1, 2, 3] as const) {
    if (!sb.running) break;
    if (tier === 2) await startMockServer(sb);
    const { attempt, launched, port } = await runTier(opts, plan, tier, {
      routers,
      timeout,
      clean,
    });
    result.attempts.push(attempt);
    if (port) {
      result.tier = tier;
      result.label = TIER_LABELS[tier];
      result.running = { ...launched, port, tier };
      if (tier > 1) result.reason = failureReason(result.attempts);
      break;
    }
    await killGroup(sb, launched);
  }
  if (result.tier === 4) result.reason = failureReason(result.attempts);

  const events = await collectShimEvents(sb, result, clean);
  result.mocks = await collectMocks(sb, events);
  result.env.sort((a, b) => a.key.localeCompare(b.key));
  return finish();
}
