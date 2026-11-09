/**
 * Frontend run strategy (M4), per layout:
 *
 *   split / nested client / workspaces   the frontend's dev server as its own process
 *   single package                       built first; Express serves it (checked on the backend)
 *
 * Steps, stopping at the first that serves HTML:
 *   1. (single package) the backend's `/` already returns the built page
 *   2. dev server: the script that runs vite / react-scripts / webpack serve (`dev`, `start`…)
 *   3. build + a small static server (with `/api` passed to the backend), when 2 fails
 *
 * Webpack 4 / react-scripts ≤ 4 on Node 17+ get `--openssl-legacy-provider` (they use MD4).
 */
import { sandboxCwd, type Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';
import { categorize, extractCrash, type Crash, type RootCause } from './classify';
import { PORTS, redactEnvValues, synth, type EnvEntry, type RunEnv } from './env';
import { SANDBOX_SHIM_DIR } from './paths';
import { frontendCodePorts } from './ports';
import { killGroup, launch, probe, runToEnd, type Launched } from './proc';
import type { ReadFile } from './start';

type Pkg = {
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

export type FrontendPlan = {
  dir: string;
  tool: string;
  /** Same package as the backend (single-package layout). */
  sameAsBackend: boolean;
  dev: { script: string | null; command: string } | null;
  build: { script: string; command: string } | null;
  ports: number[];
  legacyOpenssl: boolean;
};

const at = (dir: string, file: string) => (dir === '.' ? file : posix.join(dir, file));

const DEV_RUNNER =
  /\b(vite(?!\s+(build|preview))|react-scripts\s+start|craco\s+start|react-app-rewired\s+start|webpack(-dev-server|\s+serve)|webpack\s+.*--serve|parcel(?!\s+build)|rsbuild\s+dev|snowpack\s+dev)\b/;
const NOT_DEV =
  /\b(serve\s+-s|node\s+\S+\.c?js|nodemon|concurrently|npm-run-all|run-p|ts-node|tsx\s)/;

const major = (range: string | undefined) => {
  const m = range?.match(/(\d+)/);
  return m ? Number(m[1]) : null;
};

/** How to start the frontend, from its package.json. Null when the project has no frontend. */
export async function frontendPlan(
  manifest: ProjectManifest,
  read: ReadFile,
  nodeVersion: string,
): Promise<FrontendPlan | null> {
  const fe = manifest.frontend;
  if (!fe) return null;
  let pkg: Pkg = {};
  try {
    pkg = JSON.parse((await read(at(fe.dir, 'package.json'))) ?? '{}') as Pkg;
  } catch {
    // keep defaults
  }
  const scripts = pkg.scripts ?? {};
  const deps = { ...pkg.devDependencies, ...pkg.dependencies };
  const sameAsBackend = manifest.backend?.dir === fe.dir;

  const names = [
    'dev',
    'start',
    'serve',
    'develop',
    'client',
    'frontend',
    'start:dev',
    'dev:client',
    'client:dev',
  ];
  let script =
    names.find((n) => scripts[n] && DEV_RUNNER.test(scripts[n]!)) ??
    Object.keys(scripts).find(
      (n) => DEV_RUNNER.test(scripts[n]!) && !/build|preview|test|lint/.test(n),
    ) ??
    null;
  if (!script && !sameAsBackend)
    script = ['dev', 'start'].find((n) => scripts[n] && !NOT_DEV.test(scripts[n]!)) ?? null;
  let dev: FrontendPlan['dev'] = script ? { script, command: `npm run ${script}` } : null;
  if (!dev && fe.tool === 'vite') dev = { script: null, command: 'npx --no vite' };
  if (!dev && fe.tool === 'cra') dev = { script: null, command: 'npx --no react-scripts start' };

  const buildName = ['build', 'build:client', 'client:build', 'build:frontend'].find(
    (n) => scripts[n],
  );
  const build = buildName ? { script: buildName, command: `npm run ${buildName}` } : null;

  const node = Number(nodeVersion);
  const reactScripts = major(deps['react-scripts']);
  const webpack = major(deps.webpack);
  const legacyOpenssl =
    node >= 17 &&
    ((reactScripts !== null && reactScripts <= 4) || (webpack !== null && webpack <= 4));

  return {
    dir: fe.dir,
    tool: fe.tool,
    sameAsBackend,
    dev,
    build,
    ports: await frontendCodePorts(fe.dir, fe.tool, script ? scripts[script] : undefined, read),
    legacyOpenssl,
  };
}

/** Frontend env: stand-ins for frontend keys (API URLs point at the backend), plus dev-server switches. */
export function frontendEnv(
  manifest: Pick<ProjectManifest, 'envVars'>,
  opts: { seed: string; port: number; backendPort: number },
): { values: Record<string, string>; entries: EnvEntry[] } {
  const values: Record<string, string> = {
    PORT: String(opts.port),
    BROWSER: 'none',
    CI: 'false',
    // CRA 5 with a `proxy` field and no HOST crashes on an empty allowedHosts list.
    DANGEROUSLY_DISABLE_HOST_CHECK: 'true',
    GENERATE_SOURCEMAP: 'false',
    DISABLE_ESLINT_PLUGIN: 'true',
    TSC_COMPILE_ON_ERROR: 'true',
    NODE_ENV: 'development',
  };
  const entries: EnvEntry[] = [];
  for (const v of manifest.envVars) {
    if (v.scope !== 'frontend' && v.scope !== 'both') continue;
    const bare = v.key.replace(/^(REACT_APP_|VITE_|NEXT_PUBLIC_|PUBLIC_)/, '');
    const type = bare && synth.KEY.test(bare) ? synth.inferType(bare) : v.inferredType;
    let value = synth.synthValue(bare || v.key, type, { seed: opts.seed });
    if (type === 'url' && value === `http://localhost:${PORTS.backend}`)
      value = `http://localhost:${opts.backendPort}`;
    values[v.key] = value;
    entries.push({ key: v.key, type, source: 'synthesised', value, documented: v.documented });
  }
  return { values, entries };
}

export type FrontendAttempt = {
  kind: 'backend' | 'dev' | 'build' | 'static';
  command: string;
  outcome: 'html' | 'not_html' | 'exited' | 'timeout' | 'built' | 'build_failed';
  port?: number;
  portSource?: string;
  httpStatus?: number | null;
  exitCode?: number | null;
  durationMs: number;
  log: string;
};

export type FrontendResult = {
  dir: string;
  tool: string;
  /** How it ended up served; null when it wasn't. */
  mode: 'backend' | 'dev' | 'static' | null;
  port?: number;
  /** Start → first HTML answer. */
  startupMs?: number;
  attempts: FrontendAttempt[];
  env: EnvEntry[];
  cause?: RootCause;
  crash?: Crash | null;
  /** The process left running (none for `backend` mode). */
  running?: Launched & { port: number };
};

const OSSL = /ERR_OSSL_EVP_UNSUPPORTED|digital envelope routines/;
const OUT_DIRS = ['dist', 'build', 'out', 'www', 'public/build', 'client/dist', 'client/build'];

type FrontendOptions = {
  sandbox: Sandbox;
  plan: FrontendPlan;
  manifest: ProjectManifest;
  env: RunEnv;
  seed: string;
  backend: { port: number; html: boolean; startupMs?: number; running?: Launched } | null;
  devTimeoutMs?: number;
  buildTimeoutMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
};

/** What every frontend step shares: where it runs, its env and ports, and the result so far. */
type FrontendRun = {
  sb: Sandbox;
  plan: FrontendPlan;
  opts: FrontendOptions;
  clean: (t: string) => string;
  cwd: string;
  port: number;
  backendPort: number;
  env: Record<string, string>;
  ignore: number[];
  fallback: number[];
  /** Set once a run failed with the OpenSSL 3 error: later runs add the legacy provider. */
  legacy: boolean;
  result: FrontendResult;
};

const legacyFlags = (run: FrontendRun) => (run.legacy ? ['--openssl-legacy-provider'] : []);
const legacyNote = (run: FrontendRun) =>
  run.legacy ? '  # NODE_OPTIONS=--openssl-legacy-provider' : '';
const servesHtml = (v: { state: string; html?: boolean; status?: number | null }) =>
  v.state === 'up' && !!v.html && (v.status ?? 500) < 400;

/** Single package: Express may already serve the built frontend. */
function backendServesFrontend(run: FrontendRun): boolean {
  const backend = run.opts.backend;
  if (!run.plan.sameAsBackend || !backend?.html) return false;
  run.result.mode = 'backend';
  run.result.port = backend.port;
  run.result.startupMs = backend.startupMs;
  run.result.attempts.push({
    kind: 'backend',
    command: `GET / on the backend (port ${backend.port})`,
    outcome: 'html',
    port: backend.port,
    durationMs: 0,
    log: '',
  });
  return true;
}

/** The dev server (retried once with the OpenSSL legacy provider when that's the error). */
async function tryDevServer(run: FrontendRun): Promise<boolean> {
  const { sb, plan } = run;
  if (!plan.dev) return false;
  for (let round = 0; round < 2; round++) {
    const p = await launch(sb, {
      name: `frontend-dev-${round}`,
      cwd: run.cwd,
      command: plan.dev.command,
      mode: 'frontend',
      env: run.env,
      nodeFlags: legacyFlags(run),
    });
    run.opts.log?.('frontend dev server started', {
      command: plan.dev.command,
      legacy: run.legacy,
    });
    const v = await probe(sb, p, {
      timeoutMs: run.opts.devTimeoutMs ?? 120_000,
      html: true,
      ports: plan.ports.filter((x) => !run.ignore.includes(x)),
      ignore: run.ignore,
      fallback: run.fallback,
    });
    const log = run.clean(await sb.readFile(p.log, 200_000));
    const ok = servesHtml(v);
    run.result.attempts.push({
      kind: 'dev',
      command: plan.dev.command + legacyNote(run),
      outcome: ok ? 'html' : v.state === 'up' ? 'not_html' : v.state,
      port: v.port,
      portSource: v.source,
      httpStatus: v.status ?? null,
      exitCode: v.code ?? null,
      durationMs: Date.now() - p.startedAt,
      log,
    });
    if (ok && v.port) {
      run.result.mode = 'dev';
      run.result.port = v.port;
      run.result.startupMs = Date.now() - p.startedAt;
      run.result.running = { ...p, port: v.port };
      return true;
    }
    await killGroup(sb, p);
    if (run.legacy || !OSSL.test(log)) return false;
    run.legacy = true;
  }
  return false;
}

/** The production build (retried once with the OpenSSL legacy provider). True when it built. */
async function buildFrontend(run: FrontendRun): Promise<boolean> {
  const { sb, plan } = run;
  if (!plan.build) return false;
  for (let round = 0; round < 2; round++) {
    const built = await runToEnd(sb, {
      name: `frontend-build-${round}`,
      cwd: run.cwd,
      command: plan.build.command,
      mode: 'frontend',
      env: { ...run.env, NODE_ENV: 'production' },
      nodeFlags: legacyFlags(run),
      timeoutMs: run.opts.buildTimeoutMs ?? 300_000,
    });
    const log = run.clean(built.log);
    run.result.attempts.push({
      kind: 'build',
      command: plan.build.command + legacyNote(run),
      outcome: built.code === 0 ? 'built' : 'build_failed',
      exitCode: built.code,
      durationMs: built.durationMs,
      log,
    });
    if (built.code === 0) return true;
    if (run.legacy || !OSSL.test(log)) return false;
    run.legacy = true;
  }
  return false;
}

/** Single package: Express serves the build now that it exists. */
async function backendServesBuild(run: FrontendRun): Promise<boolean> {
  const backend = run.opts.backend;
  if (!run.plan.sameAsBackend || !backend?.running) return false;
  const t = Date.now();
  const v = await probe(
    run.sb,
    { ...backend.running },
    { timeoutMs: 10_000, ports: [backend.port], only: true, html: true },
  );
  if (!servesHtml(v)) return false;
  run.result.attempts.push({
    kind: 'backend',
    command: `GET / on the backend (port ${backend.port}) after the build`,
    outcome: 'html',
    port: backend.port,
    httpStatus: v.status ?? null,
    durationMs: Date.now() - t,
    log: '',
  });
  run.result.mode = 'backend';
  run.result.port = backend.port;
  return true;
}

/** Serves the build output folder with the static server (proxying API calls to the backend). */
async function serveBuild(run: FrontendRun): Promise<boolean> {
  const { sb, cwd, port } = run;
  const found = await sb.exec(
    `cd ${cwd} && for d in ${OUT_DIRS.join(' ')}; do [ -f "$d/index.html" ] && { echo "$d"; break; }; done; true`,
    { timeoutMs: 30_000 },
  );
  const outDir = found.stdout.trim().split('\n')[0];
  if (!outDir) return false;
  const command = `node ${SANDBOX_SHIM_DIR}/static-server.cjs`;
  const p = await launch(sb, {
    name: 'frontend-static',
    cwd,
    command,
    mode: 'none',
    env: {
      CODELENS_STATIC_DIR: `${cwd}/${outDir}`,
      CODELENS_STATIC_PORT: String(port),
      CODELENS_BACKEND_PORT: String(run.backendPort),
    },
  });
  const v = await probe(sb, p, {
    timeoutMs: 20_000,
    html: true,
    ports: [port],
    ignore: run.ignore,
    fallback: [port],
  });
  const ok = servesHtml(v);
  run.result.attempts.push({
    kind: 'static',
    command: `${command}  # serving ${run.plan.dir === '.' ? '' : run.plan.dir + '/'}${outDir}`,
    outcome: ok ? 'html' : v.state === 'up' ? 'not_html' : v.state,
    port: v.port,
    httpStatus: v.status ?? null,
    durationMs: Date.now() - p.startedAt,
    log: run.clean(await sb.readFile(p.log, 50_000)),
  });
  if (ok && v.port) {
    run.result.mode = 'static';
    run.result.port = v.port;
    run.result.startupMs = Date.now() - p.startedAt;
    run.result.running = { ...p, port: v.port };
    return true;
  }
  await killGroup(sb, p);
  return false;
}

/**
 * Starts the frontend; the first way that serves HTML wins: the backend already serves it, the
 * dev server, or a production build (served by the backend, else by the static server).
 */
export async function runFrontend(opts: FrontendOptions): Promise<FrontendResult> {
  const { plan } = opts;
  const backendPort = opts.backend?.port ?? PORTS.backend;
  const port = backendPort === PORTS.frontend ? PORTS.frontend + 1 : PORTS.frontend;
  const fenv = frontendEnv(opts.manifest, { seed: opts.seed, port, backendPort });
  const ignore = [backendPort, PORTS.mock, PORTS.harness];
  const run: FrontendRun = {
    sb: opts.sandbox,
    plan,
    opts,
    clean: (t) => redactEnvValues(t, opts.env.values, opts.env.privateKeys),
    cwd: sandboxCwd(plan.dir),
    port,
    backendPort,
    env: fenv.values,
    ignore,
    fallback: [...new Set([port, ...plan.ports, 5173, 3000, 3001, 8080, 4200, 1234])].filter(
      (p) => !ignore.includes(p),
    ),
    legacy: plan.legacyOpenssl,
    result: { dir: plan.dir, tool: plan.tool, mode: null, attempts: [], env: fenv.entries },
  };

  if (backendServesFrontend(run) || (await tryDevServer(run))) return run.result;
  if ((await buildFrontend(run)) && ((await backendServesBuild(run)) || (await serveBuild(run))))
    return run.result;

  const result = run.result;
  result.cause = frontendCause(result);
  const failing = [...result.attempts].reverse().find((a) => a.log.trim());
  result.crash = failing ? extractCrash(failing.log) : null;
  return result;
}

function frontendCause(r: FrontendResult): RootCause {
  const dev = r.attempts.find((a) => a.kind === 'dev');
  const build = [...r.attempts].reverse().find((a) => a.kind === 'build');
  if (!dev && !build)
    return { part: 'frontend', category: 'no_frontend_script', detail: 'No dev or build script.' };
  if (dev?.outcome === 'not_html')
    return {
      part: 'frontend',
      category: 'frontend_no_html',
      detail: `Port ${dev.port} answered with status ${dev.httpStatus ?? '?'} but no HTML page.`,
    };
  const statics = r.attempts.filter((a) => a.kind === 'static');
  if (!dev && build?.outcome === 'built' && !statics.length)
    return {
      part: 'frontend',
      category: 'frontend_no_html',
      detail:
        'The build finished but produced no index.html (looked in dist/, build/, out/, public/…).',
    };
  // No dev server: blame the static server if it ran, else the build.
  const source = build?.outcome === 'build_failed' ? build : (dev ?? statics.at(-1) ?? build!);
  const c = categorize(source.log, {
    outcome: source.outcome === 'timeout' ? 'timeout' : 'exited',
    exitCode: source.exitCode,
  });
  if (
    source.kind === 'build' &&
    ['runtime_error', 'exited_silently', 'syntax_error'].includes(c.category)
  )
    return { part: 'frontend', category: 'frontend_build_failed', detail: c.detail };
  return { part: 'frontend', ...c };
}
