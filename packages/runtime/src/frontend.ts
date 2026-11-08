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
import type { Sandbox } from '@codelens/sandbox';
import type { ProjectManifest } from '@codelens/shared';
import { posix } from 'node:path';
import { categorize, extractCrash, type Crash, type RootCause } from './classify';
import { PORTS, redact, synth, type EnvEntry, type RunEnv } from './env';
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
const cwdOf = (dir: string) => (dir === '.' ? '/work/src' : `/work/src/${dir}`);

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

export async function runFrontend(opts: {
  sandbox: Sandbox;
  plan: FrontendPlan;
  manifest: ProjectManifest;
  env: RunEnv;
  seed: string;
  backend: { port: number; html: boolean; startupMs?: number; running?: Launched } | null;
  devTimeoutMs?: number;
  buildTimeoutMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}): Promise<FrontendResult> {
  const { plan, sandbox: sb } = opts;
  const clean = (t: string) => redact(t, opts.env.values, opts.env.privateKeys);
  const backendPort = opts.backend?.port ?? PORTS.backend;
  const port = backendPort === PORTS.frontend ? PORTS.frontend + 1 : PORTS.frontend;
  const fenv = frontendEnv(opts.manifest, { seed: opts.seed, port, backendPort });
  const result: FrontendResult = {
    dir: plan.dir,
    tool: plan.tool,
    mode: null,
    attempts: [],
    env: fenv.entries,
  };
  const ignore = [backendPort, PORTS.mock, PORTS.harness];
  const fallback = [...new Set([port, ...plan.ports, 5173, 3000, 3001, 8080, 4200, 1234])].filter(
    (p) => !ignore.includes(p),
  );
  const cwd = cwdOf(plan.dir);

  // 1. Single package: Express may already serve the built frontend.
  if (plan.sameAsBackend && opts.backend?.html) {
    result.mode = 'backend';
    result.port = opts.backend.port;
    result.startupMs = opts.backend.startupMs;
    result.attempts.push({
      kind: 'backend',
      command: `GET / on the backend (port ${opts.backend.port})`,
      outcome: 'html',
      port: opts.backend.port,
      durationMs: 0,
      log: '',
    });
    return result;
  }

  let legacy = plan.legacyOpenssl;
  const flags = () => (legacy ? ['--openssl-legacy-provider'] : []);

  // 2. Dev server.
  if (plan.dev) {
    for (let round = 0; round < 2; round++) {
      const p = await launch(sb, {
        name: `frontend-dev-${round}`,
        cwd,
        command: plan.dev.command,
        mode: 'frontend',
        env: fenv.values,
        nodeFlags: flags(),
      });
      opts.log?.('frontend dev server started', { command: plan.dev.command, legacy });
      const v = await probe(sb, p, {
        timeoutMs: opts.devTimeoutMs ?? 120_000,
        html: true,
        ports: plan.ports.filter((x) => !ignore.includes(x)),
        ignore,
        fallback,
      });
      const log = clean(await sb.readFile(p.log, 200_000));
      const ok = v.state === 'up' && v.html && (v.status ?? 500) < 400;
      result.attempts.push({
        kind: 'dev',
        command: plan.dev.command + (legacy ? '  # NODE_OPTIONS=--openssl-legacy-provider' : ''),
        outcome: ok ? 'html' : v.state === 'up' ? 'not_html' : v.state,
        port: v.port,
        portSource: v.source,
        httpStatus: v.status ?? null,
        exitCode: v.code ?? null,
        durationMs: Date.now() - p.startedAt,
        log,
      });
      if (ok && v.port) {
        result.mode = 'dev';
        result.port = v.port;
        result.startupMs = Date.now() - p.startedAt;
        result.running = { ...p, port: v.port };
        return result;
      }
      await killGroup(sb, p);
      if (!legacy && OSSL.test(log)) {
        legacy = true;
        continue;
      }
      break;
    }
  }

  // 3. Build, then serve the output.
  if (plan.build) {
    let built: Awaited<ReturnType<typeof runToEnd>> | null = null;
    for (let round = 0; round < 2; round++) {
      built = await runToEnd(sb, {
        name: `frontend-build-${round}`,
        cwd,
        command: plan.build.command,
        mode: 'frontend',
        env: { ...fenv.values, NODE_ENV: 'production' },
        nodeFlags: flags(),
        timeoutMs: opts.buildTimeoutMs ?? 300_000,
      });
      const log = clean(built.log);
      result.attempts.push({
        kind: 'build',
        command: plan.build.command + (legacy ? '  # NODE_OPTIONS=--openssl-legacy-provider' : ''),
        outcome: built.code === 0 ? 'built' : 'build_failed',
        exitCode: built.code,
        durationMs: built.durationMs,
        log,
      });
      if (built.code !== 0 && !legacy && OSSL.test(log)) {
        legacy = true;
        continue;
      }
      break;
    }
    // Single package: Express serves the build now that it exists.
    if (built?.code === 0 && plan.sameAsBackend && opts.backend?.running) {
      const t = Date.now();
      const v = await probe(
        sb,
        { ...opts.backend.running },
        {
          timeoutMs: 10_000,
          ports: [opts.backend.port],
          only: true,
          html: true,
        },
      );
      if (v.state === 'up' && v.html && (v.status ?? 500) < 400) {
        result.attempts.push({
          kind: 'backend',
          command: `GET / on the backend (port ${opts.backend.port}) after the build`,
          outcome: 'html',
          port: opts.backend.port,
          httpStatus: v.status ?? null,
          durationMs: Date.now() - t,
          log: '',
        });
        result.mode = 'backend';
        result.port = opts.backend.port;
        return result;
      }
    }
    if (built?.code === 0) {
      const found = await sb.exec(
        `cd ${cwd} && for d in ${OUT_DIRS.join(' ')}; do [ -f "$d/index.html" ] && { echo "$d"; break; }; done; true`,
        { timeoutMs: 30_000 },
      );
      const outDir = found.stdout.trim().split('\n')[0];
      if (outDir) {
        const command = `node ${SANDBOX_SHIM_DIR}/static-server.cjs`;
        const p = await launch(sb, {
          name: 'frontend-static',
          cwd,
          command,
          mode: 'none',
          env: {
            CODELENS_STATIC_DIR: `${cwd}/${outDir}`,
            CODELENS_STATIC_PORT: String(port),
            CODELENS_BACKEND_PORT: String(backendPort),
          },
        });
        const v = await probe(sb, p, {
          timeoutMs: 20_000,
          html: true,
          ports: [port],
          ignore,
          fallback: [port],
        });
        const ok = v.state === 'up' && v.html && (v.status ?? 500) < 400;
        result.attempts.push({
          kind: 'static',
          command: `${command}  # serving ${plan.dir === '.' ? '' : plan.dir + '/'}${outDir}`,
          outcome: ok ? 'html' : v.state === 'up' ? 'not_html' : v.state,
          port: v.port,
          httpStatus: v.status ?? null,
          durationMs: Date.now() - p.startedAt,
          log: clean(await sb.readFile(p.log, 50_000)),
        });
        if (ok && v.port) {
          result.mode = 'static';
          result.port = v.port;
          result.startupMs = Date.now() - p.startedAt;
          result.running = { ...p, port: v.port };
          return result;
        }
        await killGroup(sb, p);
      }
    }
  }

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
      detail: 'The build finished but produced no index.html (looked in dist/, build/, out/, public/…).',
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
