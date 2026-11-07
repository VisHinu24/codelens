/**
 * Report findings from the boot ladder (module M3a). Logs and the result file are the evidence.
 * Mocked third-party services are listed but not penalised (PRD M3a rules); missing or
 * undocumented env vars are reported by static analysis (Engineering), not here.
 */
import { FindingsBuilder, type Evidence, type Finding } from '@codelens/shared';
import type { BootResult } from './boot';

export function bootFindings(
  result: BootResult,
  keys: { logs: Record<number, string>; result: string },
): { findings: Finding[]; evidence: Evidence[] } {
  const fb = new FindingsBuilder({ module: 'M3a', stage: 'runtime' });
  const resultEvidence = () => fb.tool('codelens-boot', keys.result);
  const logEvidence = (tier: number) => {
    const attempt = result.attempts.find((a) => a.tier === tier);
    const key = keys.logs[tier];
    if (!attempt || !key || !attempt.log.trim()) return resultEvidence();
    const lines = attempt.log.split('\n');
    const end = lines.length;
    const start = Math.max(1, end - 30);
    return fb.log(key, [start, end], lines.slice(start - 1).join('\n'));
  };
  const plan = result.plan;
  const how = plan
    ? `\`${plan.command}\` in ${plan.dir === '.' ? 'the project root' : plan.dir}`
    : '';
  const up = result.attempts.find((a) => a.outcome === 'up');

  switch (result.tier) {
    case 1:
      fb.add({
        ruleId: 'boot-tier-1',
        category: 'runnability',
        severity: 'info',
        title: 'Backend started without a .env file',
        detail: `Started with ${how}; it answered HTTP on port ${up?.port} after ${Math.round((up?.durationMs ?? 0) / 1000)}s. Label: Verified.`,
        evidence: [logEvidence(1)],
      });
      break;
    case 2:
      fb.add({
        ruleId: 'boot-tier-2',
        category: 'runnability',
        severity: 'low',
        title: 'Backend only starts with third-party services mocked',
        detail: `A normal start failed (${result.reason}) It started once outside services were mocked and startup exits were caught. Label: Verified (mocked services).`,
        evidence: [logEvidence(1), logEvidence(2)],
      });
      break;
    case 3: {
      const h = up?.harness;
      fb.add({
        ruleId: 'boot-tier-3',
        category: 'runnability',
        severity: 'medium',
        title: "Server doesn't start; routes were tested in a harness",
        detail: `${result.reason} CodeLens served the project's ${h?.mode === 'routers' ? `router files (${h.mounted.length})` : 'Express app'} in-process instead, with ${h?.routes ?? 0} route(s). Label: Verified in harness.`,
        evidence: [logEvidence(1), logEvidence(3)],
      });
      break;
    }
    default:
      fb.add({
        ruleId: 'boot-tier-4',
        category: 'runnability',
        severity: 'high',
        title: 'Backend could not be run',
        detail: `${result.reason ?? 'The backend was not started.'} Endpoints are listed from the code only. Label: Not executed.`,
        evidence: result.attempts.length
          ? [logEvidence(result.attempts[0]!.tier)]
          : [resultEvidence()],
      });
  }

  for (const exit of result.exitsBlocked.slice(0, 3)) {
    fb.add({
      ruleId: `startup-exit-${exit.where}`,
      category: 'engineering',
      severity: 'low',
      title: 'process.exit() called during startup',
      detail: `The app called process.exit(${exit.code ?? ''}) while starting${exit.where ? ` (${exit.where})` : ''}. One failed check stops the whole server; log the problem and keep serving, or fail with a clear message.`,
      evidence: [logEvidence(2)],
    });
  }

  const synthesised = result.env.filter((e) => e.source === 'synthesised');
  const runtime = result.env.filter((e) => e.source === 'runtime');
  if (synthesised.length || runtime.length) {
    fb.add({
      ruleId: 'env-synthesised',
      category: 'runnability',
      severity: 'info',
      title: `${synthesised.length + runtime.length} environment variable(s) got stand-in values`,
      detail: [
        synthesised.length ? `Found in the code: ${synthesised.map((e) => e.key).join(', ')}.` : '',
        runtime.length ? `Read only while running: ${runtime.map((e) => e.key).join(', ')}.` : '',
        'Values are listed in the report; none are real.',
      ]
        .filter(Boolean)
        .join(' '),
      evidence: [resultEvidence()],
    });
  }

  if (result.mocks.length) {
    const services = new Map<string, number>();
    for (const m of result.mocks) services.set(m.service, (services.get(m.service) ?? 0) + m.count);
    fb.add({
      ruleId: 'services-mocked',
      category: 'functionality',
      severity: 'info',
      title: 'Third-party services were mocked',
      detail: `Calls answered by CodeLens instead of the real service: ${[...services].map(([s, n]) => `${s} (${n})`).join(', ')}. Not penalised.`,
      evidence: [resultEvidence()],
    });
  }

  if (result.mongo.redirects.length) {
    fb.add({
      ruleId: 'mongo-redirected',
      category: 'runnability',
      severity: 'info',
      title: 'Database connection pointed at the sandbox MongoDB',
      detail: `Connections to ${result.mongo.redirects.map((r) => r.from).join(', ')} went to a fresh sandbox database (MongoDB ${result.mongo.version ?? '?'}).`,
      evidence: [resultEvidence()],
    });
  }

  return { findings: fb.findings, evidence: fb.evidence };
}
