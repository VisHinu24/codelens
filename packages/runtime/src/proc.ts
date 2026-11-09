/**
 * Starting project processes inside the sandbox. Each runs detached in its own process group
 * (`setsid`), with output to a log file and its exit code written to an exit file when it ends,
 * so the runner can probe it, wait for it, or kill the whole group.
 *
 * Long waits happen inside the sandbox (a polling shell loop or the probe), with a host-side
 * timeout well above them: an `exec` timeout would kill the whole sandbox.
 */
import type { Sandbox } from '@codelens/sandbox';
import { SANDBOX_SHIM_DIR } from './paths';

export const ENV_FILE = '/tmp/.codelens-env';
export const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export type ShimMode = 'boot' | 'guarded' | 'harness' | 'frontend' | 'none';

export type Launched = {
  name: string;
  pid: number;
  /** Host time the process was started (for "no crash in the first 60 s"). */
  startedAt: number;
  log: string;
  exitFile: string;
  shimLog: string;
};

export type ProbeVerdict = {
  state: 'up' | 'exited' | 'timeout';
  port?: number;
  status?: number | null;
  html?: boolean;
  source?: 'listen' | 'log' | 'code' | 'fallback';
  code?: number | null;
  ms?: number;
};

export function parseLines<T>(text: string): T[] {
  const out: T[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      // a partially written last line
    }
  }
  return out;
}

/**
 * Starts `command` in `cwd` (absolute, inside the sandbox) with the private env file loaded,
 * the shim preloaded in `mode`, and `env` exported on top. Never waits for it.
 */
export async function launch(
  sb: Sandbox,
  opts: {
    name: string;
    cwd: string;
    command: string;
    mode: ShimMode;
    env?: Record<string, string>;
    /** Extra Node flags, e.g. `--openssl-legacy-provider`. */
    nodeFlags?: string[];
  },
): Promise<Launched> {
  const files = {
    log: `/tmp/.codelens-${opts.name}.log`,
    exitFile: `/tmp/.codelens-exit-${opts.name}`,
    shimLog: `/tmp/.codelens-shim-${opts.name}.log`,
  };
  const nodeOptions = [
    '--require=/opt/codelens/watch.cjs',
    ...(opts.mode === 'none' ? [] : [`--require=${SANDBOX_SHIM_DIR}/shim.cjs`]),
    ...(opts.nodeFlags ?? []),
  ].join(' ');
  const script = [
    'set -a',
    `. ${ENV_FILE}`,
    'set +a',
    `export CODELENS_SHIM_MODE=${opts.mode === 'none' ? 'boot' : opts.mode} CODELENS_SHIM_LOG=${files.shimLog}`,
    `export NODE_OPTIONS="${nodeOptions}"`,
    ...Object.entries(opts.env ?? {}).map(([k, v]) => `export ${k}=${sh(v)}`),
    `cd ${sh(opts.cwd)} || { echo 97 > ${files.exitFile}; exit 97; }`,
    `${opts.command} > ${files.log} 2>&1 < /dev/null`,
    `echo $? > ${files.exitFile}`,
  ].join('\n');
  await sb.writeFile(`/tmp/.codelens-run-${opts.name}.sh`, script + '\n');
  // Started from a file too: `$!` must not pass through a Docker CLI wrapper's shell.
  await sb.writeFile(
    `/tmp/.codelens-launch-${opts.name}.sh`,
    `rm -f ${files.exitFile} ${files.shimLog} ${files.log}\nsetsid sh /tmp/.codelens-run-${opts.name}.sh > /dev/null 2>&1 < /dev/null &\necho $!\n`,
  );
  const startedAt = Date.now();
  const res = await sb.exec(`sh /tmp/.codelens-launch-${opts.name}.sh`, { timeoutMs: 30_000 });
  const pid = Number(res.stdout.trim().split('\n').at(-1));
  return { name: opts.name, pid, startedAt, ...files };
}

/** Waits (inside the sandbox) for the process to answer HTTP, exit, or time out. */
export async function probe(
  sb: Sandbox,
  p: Launched,
  opts: {
    timeoutMs: number;
    /** Ports found in the code, tried right away. */
    ports?: number[];
    /** Ports that belong to something else (mock server, the backend when probing a frontend). */
    ignore?: number[];
    fallback?: number[];
    html?: boolean;
    portEnv?: string;
    /** Only `ports`: no listen log, log scanning or guessing (re-checks). */
    only?: boolean;
  },
): Promise<ProbeVerdict> {
  const res = await sb.exec(`node ${SANDBOX_SHIM_DIR}/probe.cjs`, {
    env: {
      NODE_OPTIONS: '',
      CODELENS_SHIM_LOG: p.shimLog,
      CODELENS_PROBE_APPLOG: p.log,
      CODELENS_EXIT_FILE: p.exitFile,
      CODELENS_PROBE_TIMEOUT: String(opts.timeoutMs),
      CODELENS_PROBE_PORTS: (opts.ports ?? []).join(','),
      CODELENS_PROBE_IGNORE: (opts.ignore ?? []).join(','),
      ...(opts.fallback ? { CODELENS_PROBE_FALLBACK: opts.fallback.join(',') } : {}),
      ...(opts.html ? { CODELENS_PROBE_HTML: '1' } : {}),
      ...(opts.only ? { CODELENS_PROBE_ONLY: '1' } : {}),
      ...(opts.portEnv ? { PORT: opts.portEnv } : {}),
    },
    // HTML mode may hold one request for up to 60 s past the deadline.
    timeoutMs: opts.timeoutMs + (opts.html ? 120_000 : 60_000),
  });
  return parseLines<ProbeVerdict>(res.stdout).at(-1) ?? { state: 'timeout' };
}

/**
 * Starts a process that ended again with the same script. Its old log is kept as `<log>.<n>`,
 * so a crash stays readable. Returns the new handle (same files).
 */
export async function relaunch(sb: Sandbox, p: Launched, n: number): Promise<Launched> {
  await sb.exec(
    `cp ${p.log} ${p.log}.${n} 2>/dev/null; cp ${p.shimLog} ${p.shimLog}.${n} 2>/dev/null; true`,
    { timeoutMs: 30_000 },
  );
  const startedAt = Date.now();
  const res = await sb.exec(`sh /tmp/.codelens-launch-${p.name}.sh`, { timeoutMs: 30_000 });
  const pid = Number(res.stdout.trim().split('\n').at(-1));
  return { ...p, pid, startedAt };
}

/** Waits (inside the sandbox) up to `timeoutMs` for the process to end. Null: still running. */
export async function waitExit(sb: Sandbox, p: Launched, timeoutMs: number) {
  const secs = Math.max(1, Math.ceil(timeoutMs / 1000));
  const res = await sb.exec(
    `i=0; while [ ! -f ${p.exitFile} ] && [ $i -lt ${secs} ]; do sleep 1; i=$((i+1)); done; cat ${p.exitFile} 2>/dev/null || true`,
    { timeoutMs: timeoutMs + 60_000 },
  );
  const text = res.stdout.trim();
  if (!text) return null;
  const code = Number(text.split('\n').at(-1));
  return Number.isFinite(code) ? code : null;
}

/** The exit code if the process has ended, else null. */
export async function exitCode(sb: Sandbox, p: Launched) {
  const text = (await sb.readFile(p.exitFile, 100)).trim();
  if (!text) return null;
  const code = Number(text);
  return Number.isFinite(code) ? code : null;
}

export async function killGroup(sb: Sandbox, p: Launched) {
  if (Number.isFinite(p.pid))
    await sb.exec(`kill -KILL -- -${p.pid} 2>/dev/null; true`, { timeoutMs: 30_000 });
}

/** Runs a command to the end (detached), killing it at `timeoutMs`. */
export async function runToEnd(
  sb: Sandbox,
  opts: Parameters<typeof launch>[1] & { timeoutMs: number; maxLog?: number },
) {
  const p = await launch(sb, opts);
  const code = await waitExit(sb, p, opts.timeoutMs);
  if (code === null) await killGroup(sb, p);
  const log = await sb.readFile(p.log, opts.maxLog ?? 200_000);
  return {
    code,
    timedOut: code === null,
    durationMs: Date.now() - p.startedAt,
    log,
    launched: p,
  };
}
