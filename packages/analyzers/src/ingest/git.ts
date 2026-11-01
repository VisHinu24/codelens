import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { IGNORED_DIRS, isIgnoredPath, LIMITS, type Limits } from '../tree';
import { IngestError } from './errors';

/**
 * Hardened git settings for untrusted repos:
 * - the user's global/system git config and saved credentials are never used
 *   (no login pop-ups, no access to private repos through the host's account)
 * - symlinks are checked out as plain files, so nothing can point outside the project
 * - no submodules, no LFS downloads, no local-file or ext:: transports
 */
const SAFE_CONFIG = [
  'credential.helper=',
  'core.symlinks=false',
  'core.autocrlf=false',
  'core.longpaths=true',
  'core.fsmonitor=false',
  'protocol.file.allow=never',
  'protocol.ext.allow=never',
  'submodule.recurse=false',
  'advice.detachedHead=false',
].flatMap((kv) => ['-c', kv]);

/** Empty file used as the global git config (`os.devNull` isn't accepted by git on Windows). */
function emptyGitConfig() {
  const path = join(tmpdir(), 'codelens-empty.gitconfig');
  if (!existsSync(path)) writeFileSync(path, '');
  return path;
}

const safeEnv = () => ({
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_LFS_SKIP_SMUDGE: '1',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: emptyGitConfig(),
});

export class GitCommandError extends Error {
  constructor(
    message: string,
    readonly stderr: string,
    readonly timedOut: boolean,
  ) {
    super(message);
  }
}

const MAX_STDOUT = 64 * 1024 * 1024;

/** Runs git with the hardened config. Arguments are passed as an array, never through a shell. */
export function runGit(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn('git', [...SAFE_CONFIG, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, ...safeEnv() },
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? 60_000);

    child.stdout.on('data', (d: Buffer) => {
      outBytes += d.length;
      if (outBytes <= MAX_STDOUT) out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 64 * 1024) err += d.toString();
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new GitCommandError(`git could not start: ${e.message}`, '', false));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) reject(new GitCommandError('git timed out', err, true));
      else if (code !== 0) reject(new GitCommandError(`git ${args[0]} failed`, err, false));
      else resolve(Buffer.concat(out).toString('utf8'));
    });
  });
}

export type CloneOptions = {
  url: string;
  dest: string;
  branch?: string;
  commitSha?: string;
  /** Shallow clone (benchmarks). Leave out to keep history for git signals. */
  depth?: number;
  timeoutMs?: number;
  limits?: Limits;
};

export type CloneResult = {
  commitSha: string;
  commitDate: Date;
  ignoredDirs: string[];
  /** Files left out because their names aren't valid on this OS. */
  skippedPaths: string[];
};

function cloneFailure(e: unknown, branch?: string): Error {
  if (!(e instanceof GitCommandError)) return e as Error;
  if (e.timedOut) return new IngestError('clone_timeout', 'Cloning the repository took too long');
  const s = e.stderr;
  if (/Remote branch .* not found/i.test(s)) {
    return new IngestError(
      'branch_not_found',
      `Branch "${branch}" was not found in the repository`,
    );
  }
  if (
    /repository .* not found|could not read Username|Authentication failed|terminal prompts disabled|access denied|returned error: 40[134]/i.test(
      s,
    )
  ) {
    return new IngestError(
      'repo_not_found',
      'Repository not found or not public. Check the URL and that the repository is public.',
    );
  }
  // Network hiccups etc. stay retryable.
  return new Error(`git clone failed: ${s.trim().split('\n').pop() ?? 'unknown error'}`);
}

/**
 * Clones without checking out, checks the file count from the tree (cheap, before any
 * files hit the disk), then checks out everything except node_modules.
 */
export async function cloneRepo(opts: CloneOptions): Promise<CloneResult> {
  const limits = opts.limits ?? LIMITS;
  const timeoutMs = opts.timeoutMs ?? 180_000;
  const args = ['clone', '--no-checkout', '--no-tags', '--quiet'];
  if (opts.branch) args.push('--branch', opts.branch, '--single-branch');
  else if (!opts.commitSha) args.push('--single-branch');
  if (opts.depth) args.push('--depth', String(opts.depth));
  args.push('--', opts.url, opts.dest);

  try {
    await runGit(args, { timeoutMs });
  } catch (e) {
    throw cloneFailure(e, opts.branch);
  }

  const git = (a: string[]) => runGit(a, { cwd: opts.dest, timeoutMs });
  let sha: string;
  try {
    sha = (
      await git(['rev-parse', '--verify', '--quiet', `${opts.commitSha ?? 'HEAD'}^{commit}`])
    ).trim();
  } catch {
    throw new IngestError(
      'commit_not_found',
      opts.commitSha
        ? `Commit ${opts.commitSha} was not found${opts.branch ? ` on branch "${opts.branch}"` : ''}`
        : 'The repository is empty',
    );
  }

  const paths = (await git(['ls-tree', '-r', '-z', '--name-only', sha]))
    .split('\0')
    .filter(Boolean);
  const ignoredDirs = [...IGNORED_DIRS].filter((d) => paths.some((p) => p.split('/').includes(d)));
  const counted = paths.filter((p) => !isIgnoredPath(p)).length;
  if (counted > limits.maxFiles) {
    throw new IngestError(
      'too_many_files',
      `Repository has ${counted.toLocaleString('en-US')} files (excluding node_modules). The limit is ${limits.maxFiles.toLocaleString('en-US')}.`,
    );
  }

  // Names like "eslintrc.yml " (trailing space) are fine on Linux but can't exist on Windows,
  // and git refuses to check out a tree containing them. Write the other files ourselves.
  const skippedPaths =
    process.platform === 'win32'
      ? paths.filter((p) => !isIgnoredPath(p) && !isValidWindowsPath(p))
      : [];
  if (skippedPaths.length) {
    await git(['update-ref', '--no-deref', 'HEAD', sha]);
    await exportTree(opts.dest, sha, (p) => !isIgnoredPath(p) && isValidWindowsPath(p), timeoutMs);
  } else {
    await git(['sparse-checkout', 'set', '--no-cone', '/*', '!node_modules/']);
    await git(['checkout', '--quiet', '--force', '--detach', sha]);
  }
  const commitDate = new Date((await git(['log', '-1', '--format=%cI', sha])).trim());
  return { commitSha: sha, commitDate, ignoredDirs, skippedPaths };
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

/** True if every segment is a legal Windows file name. */
export function isValidWindowsPath(path: string) {
  return path.split('/').every(
    (seg) =>
      // eslint-disable-next-line no-control-regex -- control characters are what Windows forbids
      !/[<>:"|?*\x00-\x1f]/.test(seg) && !/[. ]$/.test(seg) && !WINDOWS_RESERVED.test(seg),
  );
}

/** No empty/dot segments and nothing that could land in (or alias) the .git folder. */
export function isSafeRepoPath(path: string) {
  const segs = path.split('/');
  return segs.every(
    (s) => s !== '' && s !== '.' && s !== '..' && !['.git', 'git~1'].includes(s.toLowerCase()),
  );
}

/**
 * Writes a commit's files with `git cat-file --batch` instead of `git checkout`.
 * Only regular files are written (no symlinks or submodules), each path is checked,
 * and every target must stay inside the repo folder.
 */
async function exportTree(
  repoDir: string,
  sha: string,
  keep: (path: string) => boolean,
  timeoutMs: number,
) {
  const listing = await runGit(['ls-tree', '-r', '-z', '--full-tree', sha], {
    cwd: repoDir,
    timeoutMs,
  });
  const blobs = listing
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode, type, objectSha] = line.slice(0, tab).split(' ');
      return { mode, type, sha: objectSha!, path: line.slice(tab + 1) };
    })
    .filter(
      (e) => e.type === 'blob' && e.mode !== '120000' && keep(e.path) && isSafeRepoPath(e.path),
    );
  if (blobs.length === 0) return;

  const root = resolve(repoDir);
  await new Promise<void>((done, fail) => {
    const child = spawn('git', [...SAFE_CONFIG, 'cat-file', '--batch'], {
      cwd: repoDir,
      env: { ...process.env, ...safeEnv() },
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new IngestError('clone_timeout', 'Extracting the repository took too long'));
    }, timeoutMs);
    let buf = Buffer.alloc(0);
    let i = 0;
    child.stdout.on('data', (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      try {
        while (i < blobs.length) {
          const nl = buf.indexOf(10);
          if (nl < 0) return;
          const [, kind, sizeText] = buf.subarray(0, nl).toString().split(' ');
          if (kind !== 'blob') throw new Error(`Unexpected git object for ${blobs[i]!.path}`);
          const size = Number(sizeText);
          if (buf.length < nl + 1 + size + 1) return;
          const target = resolve(root, ...blobs[i]!.path.split('/'));
          if (!target.startsWith(root + sep)) throw new Error(`Unsafe path ${blobs[i]!.path}`);
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, buf.subarray(nl + 1, nl + 1 + size));
          buf = buf.subarray(nl + 1 + size + 1);
          i++;
        }
      } catch (e) {
        child.kill('SIGKILL');
        fail(e);
      }
    });
    child.on('error', (e) => fail(e));
    child.on('close', () => {
      clearTimeout(timer);
      if (i === blobs.length) done();
      else fail(new Error('git cat-file ended before every file was written'));
    });
    child.stdin.end(blobs.map((b) => b.sha).join('\n') + '\n');
  });
}
