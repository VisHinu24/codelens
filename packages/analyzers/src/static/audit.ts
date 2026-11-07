/**
 * `npm audit` against each package-lock.json. Only the lockfile is read
 * (`--package-lock-only`): nothing is installed and no package scripts run.
 * The registry is pinned to npmjs.org so a project's .npmrc can't redirect it.
 */
import { spawn } from 'node:child_process';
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

function runNpm(args: string[], cwd: string, timeoutMs: number) {
  return new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>(
    (resolve) => {
      const isWin = process.platform === 'win32';
      // Arguments are fixed constants, so using a shell on Windows (needed for npm.cmd) is safe.
      const child = spawn(isWin ? 'npm.cmd' : 'npm', args, {
        cwd,
        shell: isWin,
        windowsHide: true,
        env: {
          ...process.env,
          npm_config_registry: 'https://registry.npmjs.org/',
          npm_config_ignore_scripts: 'true',
          npm_config_fund: 'false',
          npm_config_update_notifier: 'false',
          npm_config_audit: 'true',
        },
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
    const cwd = dir === '.' ? projectDir : join(projectDir, ...dir.split('/'));
    const res = await runNpm(['audit', '--json', '--package-lock-only'], cwd, timeoutMs);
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
