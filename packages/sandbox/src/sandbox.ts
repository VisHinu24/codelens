/**
 * One disposable sandbox per evaluation:
 *
 *   network  cl-<id>        internal (no route out); npm proxy attached only during install
 *   volume   cl-<id>-work   /work: project source, node_modules, caches (the only writable disk)
 *   app      cl-<id>-app    Node image, uid 1000, read-only root, no capabilities, limits
 *   mongo    cl-<id>-mongo  optional MongoDB on the same internal network
 *
 * Every resource carries labels (evaluation id + expiry) so a crashed worker's leftovers
 * are found and removed by the reaper. Use `Sandbox.run()` so teardown always happens.
 * Nothing on the host is ever mounted into a sandbox.
 */
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { create as createTar } from 'tar';
import {
  DEFAULT_LIMITS,
  IMAGES,
  PROXY,
  type SandboxConfig,
  type SandboxLimits,
  type SandboxMongoVersion,
  type SandboxNodeVersion,
} from './config';
import { DockerError } from './docker';
import { ensureProxy } from './proxy';
import { parseWatchLog, type WatchEvent } from './watch';

/**
 * Why a sandbox stopped. `limit`: it stopped by itself, almost always a memory or process
 * limit (under gVisor the whole sandbox stops when a limit is hit, not just one process).
 */
/** Where the project is copied inside the sandbox. */
export const SANDBOX_SRC = '/work/src';

/** Sandbox path of a project folder (`.` = the project root). */
export const sandboxCwd = (dir: string) => (dir === '.' ? SANDBOX_SRC : `${SANDBOX_SRC}/${dir}`);

export type KillReason = 'deadline' | 'timeout' | 'disk' | 'limit' | 'destroyed';

export type ExecResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** Set when the sandbox was killed while (or before) this command ran. */
  killed?: KillReason;
};

export type SandboxOptions = {
  evaluationId: string;
  nodeVersion: SandboxNodeVersion;
  mongoVersion?: SandboxMongoVersion | null;
  config: SandboxConfig;
  limits?: Partial<SandboxLimits>;
  log?: (msg: string, data?: Record<string, unknown>) => void;
  /**
   * Use a named /work volume (created if missing). With `keep`, it survives teardown so a
   * later stage can reuse the installed node_modules; remove it with `removeVolume` or the reaper.
   */
  volume?: { name: string; keep?: boolean };
};

/** How long a kept volume may outlive its sandbox before the reaper removes it. */
const KEPT_VOLUME_TTL_MS = 6 * 60 * 60 * 1000;

const WATCH_LOG = '/tmp/.codelens-watch.log';
/** Single-quotes a path for `sh -c`; no positional parameters, so any Docker CLI wrapper works. */
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const SKIP_COPY = /(^|\/)(node_modules|\.git)(\/|$)/;

/** Flags that apply to every sandbox container. */
const hardening = (runtime?: string) => [
  '--cap-drop=ALL',
  '--security-opt=no-new-privileges',
  '--read-only',
  '--ipc=private',
  ...(runtime ? [`--runtime=${runtime}`] : []),
];

export class Sandbox {
  readonly limits: SandboxLimits;
  readonly names: { app: string; mongo: string; network: string; volume: string };
  private readonly labels: string[];
  private state: 'new' | 'running' | 'killed' | 'destroyed' = 'new';
  private timers: NodeJS.Timeout[] = [];
  private proxyAttached = false;
  killedReason?: KillReason;

  private constructor(private readonly opts: SandboxOptions) {
    this.limits = { ...DEFAULT_LIMITS, ...opts.config.limits, ...opts.limits };
    const id = `cl-${opts.evaluationId
      .slice(-8)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')}${randomBytes(3).toString('hex')}`;
    this.names = {
      app: `${id}-app`,
      mongo: `${id}-mongo`,
      network: id,
      volume: opts.volume?.name ?? `${id}-work`,
    };
    const expires = Date.now() + this.limits.deadlineMs + 10 * 60 * 1000;
    this.labels = [
      '--label=codelens.sandbox=1',
      `--label=codelens.evaluation=${opts.evaluationId}`,
      `--label=codelens.expires=${expires}`,
    ];
  }

  private get docker() {
    return this.opts.config.docker;
  }

  private log(msg: string, data?: Record<string, unknown>) {
    this.opts.log?.(msg, { sandbox: this.names.network, ...data });
  }

  /** Creates a sandbox, runs `fn`, and always tears it down afterwards. */
  static async run<T>(opts: SandboxOptions, fn: (sb: Sandbox) => Promise<T>): Promise<T> {
    const sb = new Sandbox(opts);
    try {
      await sb.start();
      return await fn(sb);
    } finally {
      await sb.destroy();
    }
  }

  /** Lower-level: caller must call `destroy()` (prefer `Sandbox.run`). */
  static async create(opts: SandboxOptions) {
    const sb = new Sandbox(opts);
    try {
      await sb.start();
      return sb;
    } catch (e) {
      await sb.destroy();
      throw e;
    }
  }

  /** Fixed addresses on the sandbox subnet (Docker's DNS doesn't work under gVisor; /etc/hosts does). */
  private hosts = { mongo: '', proxy: '' };

  /** Internal network on a random private /24, retrying if it overlaps an existing one. */
  private async createNetwork() {
    for (let attempt = 0; attempt < 20; attempt++) {
      const [a, b] = [200 + (randomBytes(1)[0]! % 50), randomBytes(1)[0]!];
      const base = `10.${a}.${b}`;
      const res = await this.docker.run([
        'network',
        'create',
        '--internal',
        `--subnet=${base}.0/24`,
        `--ip-range=${base}.64/26`, // dynamic IPs .64-.127
        ...this.labels,
        this.names.network,
      ]);
      if (res.code === 0) {
        this.hosts = { mongo: `${base}.2`, proxy: `${base}.250` };
        return;
      }
      if (!/overlap|in use/i.test(res.stderr)) throw new DockerError(['network', 'create'], res);
    }
    throw new Error('Could not find a free subnet for the sandbox network');
  }

  private async start() {
    const { config, nodeVersion, mongoVersion } = this.opts;
    const l = this.limits;
    await this.createNetwork();
    const volumeLabels = this.opts.volume?.keep
      ? [
          ...this.labels.filter((l) => !l.startsWith('--label=codelens.expires=')),
          `--label=codelens.expires=${Date.now() + KEPT_VOLUME_TTL_MS}`,
        ]
      : this.labels;
    await this.docker.ok(['volume', 'create', ...volumeLabels, this.names.volume]);

    if (mongoVersion) {
      await this.docker.ok([
        'run',
        '-d',
        '--rm',
        `--name=${this.names.mongo}`,
        `--network=${this.names.network}`,
        '--network-alias=mongo',
        `--ip=${this.hosts.mongo}`,
        ...this.labels,
        ...hardening(config.runtime),
        '--user=999:999',
        '--mount=type=tmpfs,destination=/data/db,tmpfs-size=1073741824,tmpfs-mode=1777',
        '--mount=type=tmpfs,destination=/tmp,tmpfs-size=67108864,tmpfs-mode=1777',
        '--cpus=0.5',
        '--memory=768m',
        '--memory-swap=768m',
        '--pids-limit=256',
        '--entrypoint=mongod',
        IMAGES.mongo(mongoVersion),
        '--bind_ip_all',
        '--nounixsocket',
        '--quiet',
        '--wiredTigerCacheSizeGB=0.25',
      ]);
    }

    await this.docker.ok([
      'run',
      '-d',
      '--rm',
      '--init',
      `--name=${this.names.app}`,
      '--hostname=sandbox',
      `--network=${this.names.network}`,
      `--add-host=mongo:${this.hosts.mongo}`,
      `--add-host=${PROXY.alias}:${this.hosts.proxy}`,
      ...this.labels,
      ...hardening(config.runtime),
      '--user=1000:1000',
      '--mount=type=tmpfs,destination=/tmp,tmpfs-size=536870912,tmpfs-mode=1777',
      `--mount=type=volume,source=${this.names.volume},destination=/work`,
      `--cpus=${l.cpus}`,
      `--memory=${l.memoryMb}m`,
      `--memory-swap=${l.memoryMb}m`,
      `--pids-limit=${l.pids}`,
      '--ulimit=nofile=4096:4096',
      `--env=NODE_OPTIONS=--require=/opt/codelens/watch.cjs`,
      `--env=CODELENS_WATCH_LOG=${WATCH_LOG}`,
      `--env=CODELENS_ALLOWED_HOSTS=${this.hosts.mongo},${this.hosts.proxy}`,
      IMAGES.node(nodeVersion),
      'sleep',
      'infinity',
    ]);
    this.state = 'running';
    this.log('sandbox started', {
      runtime: config.runtime ?? 'default',
      node: nodeVersion,
      mongo: mongoVersion ?? null,
    });

    const deadline = setTimeout(() => void this.kill('deadline'), l.deadlineMs);
    deadline.unref();
    this.timers.push(deadline);
    const disk = setInterval(() => void this.checkDisk(), 15_000);
    disk.unref();
    this.timers.push(disk);
  }

  get running() {
    return this.state === 'running';
  }

  /** Asks Docker whether the app container still exists and runs. */
  private async isAlive() {
    const res = await this.docker.run(['inspect', '-f', '{{.State.Running}}', this.names.app], {
      timeoutMs: 15_000,
    });
    return res.code === 0 && res.stdout.trim() === 'true';
  }

  /**
   * Whether the whole sandbox stopped (gVisor stops it at a resource limit). A command killed
   * by a signal (exit ≥ 128) can return a moment before the container is gone, so look again
   * for a couple of seconds in that case.
   */
  private async stoppedSoon(exitCode: number | null) {
    const checks = exitCode !== null && exitCode >= 128 ? 5 : 1;
    for (let i = 0; i < checks; i++) {
      if (i) await new Promise((r) => setTimeout(r, 500));
      if (!(await this.isAlive())) return true;
    }
    return false;
  }

  /** Streams a project folder into /work/src (node_modules and .git are skipped). */
  async copyIn(projectDir: string) {
    await this.copyDir(projectDir, SANDBOX_SRC);
  }

  /** Streams a local folder into `dest` inside the sandbox (node_modules and .git are skipped). */
  async copyDir(localDir: string, dest: string) {
    const stream = createTar(
      {
        cwd: localDir,
        portable: true,
        follow: false,
        filter: (p) => !SKIP_COPY.test(p.replace(/\\/g, '/')),
      },
      ['.'],
    ) as unknown as Readable;
    const res = await this.execRaw(
      [
        'sh',
        '-c',
        `mkdir -p ${sq(dest)} && tar -x -f - -C ${sq(dest)} --no-same-owner --no-same-permissions`,
      ],
      { input: stream, timeoutMs: 5 * 60_000 },
    );
    if (res.exitCode !== 0)
      throw new Error(`Copying files into the sandbox failed: ${res.stderr.trim()}`);
  }

  /**
   * Writes a file readable only by the sandbox user. The content goes through stdin, never the
   * command line, so secrets in it don't show up in process lists or Docker errors.
   */
  async writeFile(path: string, content: string) {
    const res = await this.execRaw(['sh', '-c', `umask 077 && cat > ${sq(path)}`], {
      input: Readable.from([Buffer.from(content)]),
      timeoutMs: 60_000,
    });
    if (res.exitCode !== 0)
      throw new Error(`Writing ${path} in the sandbox failed: ${res.stderr.trim()}`);
  }

  /** Reads a text file from the sandbox (at most the last `maxBytes`); empty when missing. */
  async readFile(path: string, maxBytes = 1_000_000) {
    const res = await this.execRaw(
      ['sh', '-c', `tail -c ${Math.floor(maxBytes)} ${sq(path)} 2>/dev/null || true`],
      {
        timeoutMs: 60_000,
      },
    );
    return res.stdout;
  }

  /** Runs a shell command as the sandbox user. A timeout kills the whole sandbox. */
  async exec(
    command: string,
    opts: { timeoutMs?: number; env?: Record<string, string>; cwd?: string } = {},
  ): Promise<ExecResult> {
    return this.execRaw(['sh', '-c', command], opts);
  }

  private async execRaw(
    argv: string[],
    opts: { timeoutMs?: number; env?: Record<string, string>; cwd?: string; input?: Readable } = {},
  ): Promise<ExecResult> {
    if (this.state !== 'running') {
      return {
        exitCode: null,
        stdout: '',
        stderr: 'sandbox is not running',
        durationMs: 0,
        timedOut: false,
        killed: this.killedReason ?? 'destroyed',
      };
    }
    const started = Date.now();
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const res = await this.docker.run(
      [
        'exec',
        ...(opts.input ? ['-i'] : []),
        '-u',
        '1000:1000',
        '-w',
        opts.cwd ?? SANDBOX_SRC,
        ...env,
        this.names.app,
        ...argv,
      ],
      { timeoutMs: opts.timeoutMs, input: opts.input },
    );
    if (res.timedOut) await this.kill('timeout');
    else if (res.code !== 0 && this.state === 'running' && (await this.stoppedSoon(res.code))) {
      this.state = 'killed';
      this.killedReason = 'limit';
      this.log('sandbox stopped by itself (resource limit)', { exitCode: res.code });
    }
    return {
      exitCode: res.code,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: Date.now() - started,
      timedOut: res.timedOut,
      ...(this.killedReason ? { killed: this.killedReason } : {}),
    };
  }

  /** Install mode: attach the npm proxy (the only reachable host). Returns env for npm/yarn/pnpm. */
  async allowInstallNetwork() {
    await ensureProxy(this.opts.config);
    await this.docker.ok([
      'network',
      'connect',
      `--alias=${PROXY.alias}`,
      `--ip=${this.hosts.proxy}`,
      this.names.network,
      PROXY.container,
    ]);
    this.proxyAttached = true;
    const registry = `http://${PROXY.alias}:${PROXY.port}/`;
    return {
      npm_config_registry: registry,
      // package-lock.json may name other registry hosts (e.g. registry.yarnpkg.com); use the proxy.
      npm_config_replace_registry_host: 'always',
      YARN_REGISTRY: registry,
      YARN_NPM_REGISTRY_SERVER: registry,
      YARN_ENABLE_TELEMETRY: '0',
      // Corepack appends "/<name>" itself; a trailing slash makes "//pnpm", which the proxy 404s.
      COREPACK_NPM_REGISTRY: registry.replace(/\/$/, ''),
      COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
      CODELENS_ALLOWED_HOSTS: PROXY.alias,
    };
  }

  /** Run mode: detach the proxy, leaving no route anywhere. */
  async blockNetwork() {
    if (!this.proxyAttached) return;
    await this.docker.run(['network', 'disconnect', '-f', this.names.network, PROXY.container]);
    this.proxyAttached = false;
  }

  /** What the watcher saw (network, file writes outside the project, download tools). */
  async watchEvents(): Promise<WatchEvent[]> {
    if (this.state !== 'running') return [];
    const res = await this.docker.run(
      ['exec', '-u', '1000:1000', this.names.app, 'cat', WATCH_LOG],
      { timeoutMs: 15_000 },
    );
    return res.code === 0 ? parseWatchLog(res.stdout) : [];
  }

  async stats() {
    const out = await this.docker.run(
      ['stats', '--no-stream', '--format', '{{json .}}', this.names.app],
      { timeoutMs: 20_000 },
    );
    try {
      const s = JSON.parse(out.stdout.trim().split('\n')[0] ?? '{}') as Record<string, string>;
      return {
        cpuPercent: parseFloat(s.CPUPerc ?? '0'),
        memory: s.MemUsage ?? '',
        pids: Number(s.PIDs ?? 0),
      };
    } catch {
      return null;
    }
  }

  private async checkDisk() {
    if (this.state !== 'running') return;
    const res = await this.docker.run(
      ['exec', '-u', '1000:1000', this.names.app, 'du', '-sxm', '/work'],
      { timeoutMs: 10_000 },
    );
    const mb = Number(res.stdout.trim().split(/\s+/)[0]);
    if (Number.isFinite(mb) && mb > this.limits.diskMb) {
      this.log('disk limit exceeded', { mb, limit: this.limits.diskMb });
      await this.kill('disk');
    }
  }

  /** Stops every container now. The sandbox can't run anything afterwards. */
  async kill(reason: KillReason) {
    if (this.state !== 'running') return;
    this.state = 'killed';
    this.killedReason = reason;
    this.log('sandbox killed', { reason });
    await this.docker.run(['kill', this.names.app, this.names.mongo], { timeoutMs: 30_000 });
  }

  /** Removes every resource. Safe to call more than once; returns anything that couldn't be removed. */
  async destroy(): Promise<string[]> {
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.state === 'destroyed') return [];
    if (this.state === 'running') this.killedReason ??= 'destroyed';
    this.state = 'destroyed';

    await this.docker.run(['rm', '-f', '-v', this.names.app, this.names.mongo], {
      timeoutMs: 60_000,
    });
    if (this.proxyAttached)
      await this.docker.run(['network', 'disconnect', '-f', this.names.network, PROXY.container]);
    // Containers are removed asynchronously; retry until the network and volume can go.
    const leftovers: string[] = [];
    const toRemove: Array<readonly ['network' | 'volume', string]> = [
      ['network', this.names.network],
    ];
    if (!this.opts.volume?.keep) toRemove.push(['volume', this.names.volume]);
    for (const [kind, name] of toRemove) {
      let ok = false;
      for (let i = 0; i < 10 && !ok; i++) {
        const res = await this.docker.run(
          kind === 'network' ? ['network', 'rm', name] : ['volume', 'rm', '-f', name],
        );
        ok = res.code === 0 || /not found|no such/i.test(res.stderr);
        if (!ok) await new Promise((r) => setTimeout(r, 500));
      }
      if (!ok) leftovers.push(`${kind} ${name}`);
    }
    this.log('sandbox destroyed', { leftovers });
    return leftovers;
  }
}

/** Removes a kept /work volume (e.g. when its evaluation finishes). */
export async function removeVolume(config: SandboxConfig, name: string) {
  const res = await config.docker.run(['volume', 'rm', '-f', name], { timeoutMs: 60_000 });
  return res.code === 0 || /no such/i.test(res.stderr);
}

/** True when a /work volume (e.g. one kept by the setup stage) still exists. */
export async function volumeExists(config: SandboxConfig, name: string) {
  const res = await config.docker.run(['volume', 'inspect', name], { timeoutMs: 30_000 });
  return res.code === 0;
}

/** Caps how many sandboxes run at once in this process (a laptop fits one or two). */
export function sandboxLimiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((r) => waiting.push(r));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

export { DockerError };
