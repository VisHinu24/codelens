/**
 * Report findings from runtime verification (module M4): the run status, one finding per root
 * cause (citing the crash lines of the log), how the frontend was served, and seed data.
 */
import { FindingsBuilder, type Evidence, type Finding } from '@codelens/shared';
import { ROOT_CAUSES, type RootCause } from './classify';
import type { RunResult } from './verify';

/** Stored log keys by name: `backend`, `frontend`, `seed`, `prebuild`. */
export type RunLogKeys = Partial<Record<'backend' | 'frontend' | 'seed' | 'prebuild', string>>;

const secs = (ms?: number) => (ms === undefined ? '?' : `${Math.round(ms / 1000)}s`);

export function runFindings(
  result: RunResult,
  keys: { logs: RunLogKeys; logText: RunLogKeys; result: string },
): { findings: Finding[]; evidence: Evidence[] } {
  const fb = new FindingsBuilder({ module: 'M4', stage: 'runtime' });
  const resultEvidence = () => fb.tool('codelens-run', keys.result);
  /** The crash lines (error + stack) when found, else the last 30 lines. */
  const logEvidence = (name: keyof RunLogKeys, needle?: string | null) => {
    const key = keys.logs[name];
    const text = keys.logText[name] ?? '';
    if (!key || !text.trim()) return resultEvidence();
    const lines = text.split('\n');
    let start = Math.max(1, lines.length - 30);
    let end = lines.length;
    if (needle) {
      const i = lines.findIndex((l) => l.includes(needle.slice(0, 120)));
      if (i >= 0) {
        start = Math.max(1, i + 1 - 3);
        end = Math.min(lines.length, i + 1 + 15);
      }
    }
    return fb.log(key, [start, end], lines.slice(start - 1, end).join('\n'));
  };

  const be = result.backend;
  const fe = result.frontend;
  const how = (source?: string) =>
    source === 'listen'
      ? 'seen in its listen call'
      : source === 'log'
        ? 'read from its log'
        : source === 'code'
          ? 'found in the code'
          : 'guessed';
  const parts: string[] = [];
  if (be.health?.ok)
    parts.push(
      `Backend answered on port ${be.port} (${how(be.portSource)}) after ${secs(be.startupMs)} and was still up after ${secs(be.health.watchedMs)}${result.boot.tier === 3 ? ', in the CodeLens harness' : ''}.`,
    );
  if (fe?.health?.ok)
    parts.push(
      fe.mode === 'backend'
        ? `The backend serves the built frontend (HTML at /).`
        : `Frontend served HTML on port ${fe.port} (${fe.mode === 'dev' ? 'dev server' : 'built, then served statically'}) after ${secs(fe.startupMs)}.`,
    );
  const causeText = result.causes
    .map(
      (c) =>
        `${c.part}: ${ROOT_CAUSES[c.category]}${c.detail ? ` (${c.detail.slice(0, 200)})` : ''}`,
    )
    .join('; ');

  const statusEvidence = [resultEvidence()];
  if (result.status === 'running') {
    fb.add({
      ruleId: 'run-running',
      category: 'runnability',
      severity: 'info',
      title: 'Project runs: health check passed',
      detail: `${parts.join(' ')} No crash in the first 60 s. Status: Running.`,
      evidence: [...statusEvidence, logEvidence('backend')],
    });
  } else if (result.status === 'partial') {
    fb.add({
      ruleId: 'run-partial',
      category: 'runnability',
      severity: 'medium',
      title: 'Project only partly runs',
      detail: `${parts.join(' ')} Not running: ${causeText}. Status: Partially running.`,
      evidence: statusEvidence,
    });
  } else {
    fb.add({
      ruleId: 'run-failed',
      category: 'runnability',
      severity: 'high',
      title: 'Project does not run',
      detail: `${causeText || 'Nothing could be started.'}. Status: Failed.`,
      evidence: statusEvidence,
    });
  }

  const causeFinding = (c: RootCause) => {
    const crash = c.part === 'backend' ? be.crash : (fe?.health?.crash ?? fe?.crash ?? null);
    const stack = crash?.stack.slice(0, 3).join(' · ');
    const logName =
      c.part === 'frontend' ? 'frontend' : result.prebuild?.exitCode ? 'prebuild' : 'backend';
    fb.add({
      ruleId: `cause-${c.part}-${c.category}`,
      category: 'runnability',
      severity: c.part === 'frontend' ? 'medium' : 'high',
      title: `${c.part === 'frontend' ? 'Frontend' : c.part === 'backend' ? 'Backend' : 'Setup'}: ${ROOT_CAUSES[c.category]}`,
      detail: [c.detail, stack ? `Stack: ${stack}` : ''].filter(Boolean).join(' '),
      evidence: [logEvidence(logName, crash?.message ?? c.detail)],
    });
  };
  for (const c of result.causes) causeFinding(c);

  if (fe?.health?.ok && fe.mode === 'static') {
    fb.add({
      ruleId: 'frontend-dev-server-failed',
      category: 'runnability',
      severity: 'low',
      title: "Frontend dev server didn't start; the production build was served instead",
      detail: `The dev server (${fe.attempts.find((a) => a.kind === 'dev')?.command ?? 'none found'}) did not serve a page, but the build did.`,
      evidence: [logEvidence('frontend')],
    });
  }

  if (result.prebuild) {
    fb.add({
      ruleId: 'backend-prebuild',
      category: 'engineering',
      severity: result.prebuild.exitCode === 0 ? 'info' : 'medium',
      title:
        result.prebuild.exitCode === 0
          ? 'Backend had to be built before it could start'
          : 'Backend build failed',
      detail: `${result.prebuild.why} \`${result.prebuild.command}\` ${result.prebuild.exitCode === 0 ? 'succeeded' : `failed (exit ${result.prebuild.exitCode ?? 'timeout'})`} in ${secs(result.prebuild.durationMs)}.`,
      evidence: [logEvidence('prebuild')],
    });
  }

  const seed = result.seed;
  if (seed) {
    const collections = Object.entries(seed.counts)
      .filter(([, n]) => n > 0)
      .map(([k, n]) => `${k} (${n})`)
      .slice(0, 12)
      .join(', ');
    if (seed.source === 'project') {
      fb.add({
        ruleId: 'seed-project',
        category: 'functionality',
        severity: 'info',
        title: "Database seeded with the project's own seed script",
        detail: `\`${seed.script?.command}\` inserted ${seed.inserted} document(s): ${collections}.`,
        evidence: [logEvidence('seed')],
      });
    } else if (seed.source === 'generated') {
      const models = seed.models.filter((m) => m.inserted > 0);
      fb.add({
        ruleId: 'seed-generated',
        category: 'functionality',
        severity: 'info',
        title: 'Database seeded with generated sample documents',
        detail: `${seed.inserted} document(s) generated from ${models.length} Mongoose model(s): ${models.map((m) => `${m.name} → ${m.collection} (${m.inserted}${m.how === 'raw' ? ', schema validation bypassed' : ''})`).join(', ')}. They are CodeLens samples, not project data.`,
        evidence: [resultEvidence()],
      });
    }
    if (seed.script && seed.script.exitCode !== 0) {
      fb.add({
        ruleId: 'seed-script-failed',
        category: 'engineering',
        severity: 'low',
        title: "The project's seed script failed",
        detail: `\`${seed.script.command}\` ${seed.script.timedOut ? 'did not finish in time' : `exited with code ${seed.script.exitCode}`}.`,
        evidence: [logEvidence('seed')],
      });
    }
  }

  return { findings: fb.findings, evidence: fb.evidence };
}
