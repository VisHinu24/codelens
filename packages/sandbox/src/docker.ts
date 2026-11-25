/**
 * Thin Docker CLI runner. The CLI command is configurable so the same code drives
 * Docker Desktop (`docker`) or the Docker engine inside WSL2 Ubuntu with gVisor
 * (`wsl.exe -d Ubuntu --exec docker`). Arguments are always an array, never a shell string.
 */
import { spawn } from 'node:child_process';
import type { Readable } from 'node:stream';

export type DockerResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
};

export class DockerError extends Error {
  constructor(
    readonly args: string[],
    readonly result: DockerResult,
  ) {
    super(`docker ${args.slice(0, 3).join(' ')} failed: ${reason(result)}`);
  }
}

/** Docker's last error line. It ends with a "Run 'docker run --help'" hint that says nothing. */
function reason(result: DockerResult) {
  const lines = result.stderr
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^Run 'docker .*--help'/.test(l));
  return lines.pop() ?? `exit code ${result.code}`;
}

/** Keeps the last `max` characters (logs can be huge; the end is what matters). */
const tail = (s: string, max: number) => (s.length > max ? s.slice(s.length - max) : s);

export class DockerCli {
  constructor(readonly command: string[]) {}

  /** "docker" or "wsl.exe -d Ubuntu --exec docker" */
  static fromString(cmd: string) {
    const parts = cmd.trim().split(/\s+/);
    // `wsl.exe ... -- docker` runs through a Linux shell that expands `$` in arguments;
    // `--exec` passes them through untouched.
    if (/^wsl(\.exe)?$/i.test(parts[0] ?? '')) {
      const i = parts.indexOf('--');
      if (i > 0) parts[i] = '--exec';
    }
    return new DockerCli(parts);
  }

  run(
    args: string[],
    opts: { timeoutMs?: number; input?: Readable | Buffer | string; maxOutput?: number } = {},
  ): Promise<DockerResult> {
    const max = opts.maxOutput ?? 1_000_000;
    return new Promise((resolve) => {
      const child = spawn(this.command[0]!, [...this.command.slice(1), ...args], {
        windowsHide: true,
        stdio: [opts.input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = opts.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            child.kill('SIGKILL');
          }, opts.timeoutMs)
        : undefined;
      child.stdout!.on('data', (d) => (stdout = tail(stdout + d, max)));
      child.stderr!.on('data', (d) => (stderr = tail(stderr + d, max)));
      if (opts.input !== undefined && child.stdin) {
        child.stdin.on('error', () => {}); // the process may exit before reading everything
        if (typeof opts.input === 'string' || Buffer.isBuffer(opts.input))
          child.stdin.end(opts.input);
        else opts.input.pipe(child.stdin);
      }
      child.on('error', (e) => {
        if (timer) clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: `${stderr}${e.message}`, timedOut });
      });
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    });
  }

  /** Runs and returns stdout, throwing on a non-zero exit. */
  async ok(args: string[], opts: Parameters<DockerCli['run']>[1] = {}) {
    const res = await this.run(args, opts);
    if (res.code !== 0) throw new DockerError(args, res);
    return res.stdout;
  }
}
