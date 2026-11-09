/**
 * `npm audit` against each package-lock.json. Only the lockfile is read
 * (`--package-lock-only`): nothing is installed and no package scripts run.
 *
 * npm runs on the host, so the project must not be able to configure it: each audit runs in an
 * empty temp folder holding only package.json and package-lock.json (no project .npmrc), with
 * empty user/global config files and a minimal environment (no server secrets for an .npmrc to
 * expand). The registry is pinned to npmjs.org.
 */
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type AuditVulnerability = {
  name: string;
  severity: 'critical' | 'high' | 'moderate' | 'low' | 'info';
  isDirect: boolean;
  via: string[];
  range: string;
  fixAvailable: boolean;
};

export type AuditResult = {
  dir: string;
  status: 'completed' | 'failed';
  error?: string;
  counts: Record<string, number>;
  vulnerabilities: AuditVulnerability[];
};

export type AuditReport = {
  status: 'completed' | 'skipped' | 'failed';
  reason?: string;
  results: AuditResult[];
};

/** Host variables npm needs to run and reach the registry; nothing else is passed on. */
const PASS_ENV = [
  'PATH',
  'Path',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'SystemRoot',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

function npmEnv(config: { user: string; global: string }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
  return {
    ...env,
    npm_config_userconfig: config.user,
    npm_config_globalconfig: config.global,
    npm_config_registry: 'https://registry.npmjs.org/',
    npm_config_ignore_scripts: 'true',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
    npm_config_audit: 'true',
  };
}

/** A temp folder with only the folder's package.json and package-lock.json, plus empty npmrcs. */
async function isolatedCopy(dir: string) {
  const tmp = await mkdtemp(join(tmpdir(), 'codelens-audit-'));
  await copyFile(join(dir, 'package-lock.json'), join(tmp, 'package-lock.json'));
  await copyFile(join(dir, 'package.json'), join(tmp, 'package.json')).catch(() =>
    writeFile(join(tmp, 'package.json'), '{}'),
  );
  // Outside the project folder npm would search, and separate (npm refuses one file twice).
  const config = { user: join(tmp, 'user.npmrc'), global: join(tmp, 'global.npmrc') };
  await writeFile(config.user, '');
  await writeFile(config.global, '');
  return { tmp, config };
}

function runNpm(args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
    (resolve) => {
      const isWin = process.platform === 'win32';
      // Arguments are fixed constants, so using a shell on Windows (needed for npm.cmd) is safe.
      const child = spawn(isWin ? 'npm.cmd' : 'npm', args, {
        cwd,
        shell: isWin,
        windowsHide: true,
        env,
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => {
        if (stderr.length < 10_000) stderr += d;
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ code: -1, stdout, stderr: e.message, timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
    },
  );
}

export async function runNpmAudit(
  projectDir: string,
  lockfileDirs: string[],
  timeoutMs = 60_000,
): Promise<AuditReport> {
  if (lockfileDirs.length === 0) {
    return {
      status: 'skipped',
      reason: 'No package-lock.json found (npm audit needs one)',
      results: [],
    };
  }
  const results: AuditResult[] = [];
  for (const dir of lockfileDirs) {
    const src = dir === '.' ? projectDir : join(projectDir, ...dir.split('/'));
    const { tmp, config } = await isolatedCopy(src);
    const res = await runNpm(
      ['audit', '--json', '--package-lock-only'],
      tmp,
      npmEnv(config),
      timeoutMs,
    ).finally(() => rm(tmp, { recursive: true, force: true }));
    let json: Record<string, unknown> | null = null;
    try {
      json = JSON.parse(res.stdout);
    } catch {
      /* fall through */
    }
    if (!json || json.error) {
      const err =
        (json?.error as { summary?: string } | undefined)?.summary ??
        res.stderr.trim().split('\n').pop() ??
        'npm audit failed';
      results.push({
        dir,
        status: 'failed',
        error: res.timedOut ? 'npm audit timed out' : err,
        counts: {},
        vulnerabilities: [],
      });
      continue;
    }
    const vulns = (json.vulnerabilities ?? {}) as Record<string, Record<string, unknown>>;
    const meta = ((json.metadata as Record<string, unknown>)?.vulnerabilities ?? {}) as Record<
      string,
      number
    >;
    results.push({
      dir,
      status: 'completed',
      counts: meta,
      vulnerabilities: Object.values(vulns).map((v) => ({
        name: String(v.name),
        severity: v.severity as AuditVulnerability['severity'],
        isDirect: Boolean(v.isDirect),
        via: (v.via as unknown[])
          .map((x) => (typeof x === 'string' ? x : String((x as { title?: string }).title ?? '')))
          .filter(Boolean)
          .slice(0, 3),
        range: String(v.range ?? ''),
        fixAvailable: Boolean(v.fixAvailable),
      })),
    });
  }
  const ok = results.some((r) => r.status === 'completed');
  return ok
    ? { status: 'completed', results }
    : { status: 'failed', reason: results[0]?.error ?? 'npm audit failed', results };
}
