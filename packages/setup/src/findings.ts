/** Report findings from an install run (module M3). Every finding cites a stored install log. */
import { FindingsBuilder, type Finding, type Evidence } from '@codelens/shared';
import { FAILURE_TEXT } from './classify';
import type { SetupResult } from './ladder';

/** `logKeys[i]` is where attempt i's log was stored. */
export function setupFindings(
  result: SetupResult,
  logKeys: string[],
): { findings: Finding[]; evidence: Evidence[] } {
  const fb = new FindingsBuilder({ module: 'M3', stage: 'setup' });

  const logEvidence = (attemptIndex: number) => {
    const a = result.attempts[attemptIndex]!;
    const lines = a.log.split('\n');
    const end = lines.length;
    const start = Math.max(1, end - 25);
    return fb.log(logKeys[attemptIndex]!, [start, end], lines.slice(start - 1).join('\n'));
  };
  const attemptsFor = (dir: string) => result.attempts.filter((a) => a.target === dir);
  const where = (dir: string) => (dir === '.' ? 'the project root' : dir);

  for (const t of result.targets) {
    const tries = attemptsFor(t.dir);
    const last = tries.at(-1);
    if (!t.ok) {
      const category = t.failure ?? 'unknown';
      fb.add({
        ruleId: `install-failed-${t.dir}`,
        category: 'runnability',
        severity: 'high',
        title: `Dependencies could not be installed in ${where(t.dir)}`,
        detail: `${FAILURE_TEXT[category]} Tried ${tries.length} time(s): ${tries.map((a) => `${a.rung} on Node ${a.node}`).join(', ')}.`,
        evidence: last ? [logEvidence(last.index)] : [],
      });
      continue;
    }
    const first = tries[0];
    if (
      t.rung === 'plain' &&
      first?.rung === 'lockfile' &&
      first.failure === 'lockfile_out_of_sync'
    ) {
      fb.add({
        ruleId: `lockfile-out-of-sync-${t.dir}`,
        category: 'engineering',
        severity: 'low',
        title: `Lockfile is out of date in ${where(t.dir)}`,
        detail: `${t.lockfile} doesn't match package.json, so a clean install (\`${first.command.split(' ').slice(0, 2).join(' ')}\`) failed and a plain install was needed. Commit the updated lockfile.`,
        evidence: [logEvidence(first.index)],
      });
    }
    if (t.rung === 'legacy_peer_deps') {
      const prev = tries.filter((a) => !a.ok).at(-1)!;
      fb.add({
        ruleId: `peer-deps-${t.dir}`,
        category: 'runnability',
        severity: 'low',
        title: `Install only works with relaxed peer dependencies in ${where(t.dir)}`,
        detail:
          'Dependencies conflict with each other; the install needed --legacy-peer-deps (or the yarn/pnpm equivalent).',
        evidence: [logEvidence(prev.index)],
      });
    }
    if (t.rung === 'alt_node') {
      const prev = tries.filter((a) => !a.ok && a.node === result.nodeDetected).at(-1) ?? tries[0]!;
      fb.add({
        ruleId: `alt-node-${t.dir}`,
        category: 'runnability',
        severity: 'low',
        title: `Needed Node ${result.node} instead of Node ${result.nodeDetected}`,
        detail: `Install in ${where(t.dir)} failed on Node ${result.nodeDetected} (the version the project points to) and worked on Node ${result.node}. Declare the right version in .nvmrc or engines.node.`,
        evidence: [logEvidence(prev.index)],
      });
    }
    if (!t.lockfile) {
      const ev = first ? [logEvidence(first.index)] : [];
      fb.add({
        ruleId: `no-lockfile-${t.dir}`,
        category: 'engineering',
        severity: 'low',
        title: `No lockfile in ${where(t.dir)}`,
        detail:
          'Without a lockfile, every install can pick different dependency versions, so "works on my machine" bugs creep in.',
        evidence: ev,
      });
    }
  }

  // What install scripts tried to do (the sandbox blocked it; this records the attempt).
  const anyLog = result.attempts.length ? [logEvidence(result.attempts.length - 1)] : [];
  for (const n of result.watch.network.slice(0, 10)) {
    fb.add({
      ruleId: `install-network-${n.host}`,
      category: 'security',
      severity: 'high',
      title: `An install script tried to reach ${n.host}`,
      detail: `${n.count} attempt(s) by ${n.scripts.join(', ')}. The sandbox blocked it. Install scripts that phone home are a common way for malicious packages to steal data.`,
      evidence: anyLog,
    });
  }
  if (result.watch.files.length) {
    fb.add({
      ruleId: 'install-files-outside',
      category: 'security',
      severity: 'medium',
      title: 'Install scripts tried to write outside the project',
      detail: result.watch.files
        .slice(0, 10)
        .map((f) => `${f.op} ${f.path} (${f.scripts.join(', ')})`)
        .join('\n'),
      evidence: anyLog,
    });
  }
  for (const c of result.watch.commands.slice(0, 5)) {
    fb.add({
      ruleId: `install-command-${c.command}`,
      category: 'security',
      severity: 'medium',
      title: 'An install script ran a download tool',
      detail: `${c.command} (from ${c.scripts.join(', ')})`,
      evidence: anyLog,
    });
  }
  for (const f of result.fixes) {
    fb.add({
      ruleId: `setup-fix-${f.target}-${f.command}`,
      category: 'runnability',
      severity: 'low',
      title: `${f.source === 'ai' ? 'AI-suggested' : 'Automatic'} setup fix ${f.worked ? 'applied' : 'tried'} in ${where(f.target)}`,
      detail: `${f.description}: \`${f.command}\`. Counts against the setup score.`,
      evidence: anyLog,
    });
  }
  return { findings: fb.findings, evidence: fb.evidence };
}
