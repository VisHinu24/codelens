/**
 * Crash safety: removes sandbox containers, networks and volumes whose expiry label has
 * passed (e.g. the worker died mid-run). The worker calls this on start-up and periodically.
 */
import type { DockerCli } from './docker';

type Found = { kind: 'container' | 'network' | 'volume'; name: string; evaluation: string };

async function list(docker: DockerCli, kind: Found['kind'], olderThan: number): Promise<Found[]> {
  const args =
    kind === 'container'
      ? [
          'ps',
          '-a',
          '--filter',
          'label=codelens.sandbox=1',
          '--format',
          '{{.Names}}\t{{.Label "codelens.expires"}}\t{{.Label "codelens.evaluation"}}',
        ]
      : [
          kind,
          'ls',
          '--filter',
          'label=codelens.sandbox=1',
          '--format',
          '{{.Name}}\t{{.Label "codelens.expires"}}\t{{.Label "codelens.evaluation"}}',
        ];
  const res = await docker.run(args, { timeoutMs: 30_000 });
  if (res.code !== 0) return [];
  return res.stdout
    .split('\n')
    .filter(Boolean)
    .map((l) => l.split('\t'))
    .filter(([, expires]) => Number(expires) <= olderThan)
    .map(([name, , evaluation]) => ({ kind, name: name!, evaluation: evaluation ?? '' }));
}

/**
 * Removes expired sandbox resources. `evaluationId` limits it to one evaluation (ignores expiry);
 * `keepVolumes` leaves its /work volumes (e.g. the install a later stage still needs).
 */
export async function reapSandboxes(
  docker: DockerCli,
  opts: { now?: number; evaluationId?: string; keepVolumes?: boolean } = {},
) {
  const cutoff = opts.evaluationId ? Number.MAX_SAFE_INTEGER : (opts.now ?? Date.now());
  const removed: Found[] = [];
  const kinds = opts.keepVolumes
    ? (['container', 'network'] as const)
    : (['container', 'network', 'volume'] as const);
  for (const kind of kinds) {
    for (const f of await list(docker, kind, cutoff)) {
      if (opts.evaluationId && f.evaluation !== opts.evaluationId) continue;
      const args =
        kind === 'container'
          ? ['rm', '-f', '-v', f.name]
          : kind === 'network'
            ? ['network', 'rm', f.name]
            : ['volume', 'rm', '-f', f.name];
      const res = await docker.run(args, { timeoutMs: 60_000 });
      if (res.code === 0) removed.push(f);
    }
  }
  return removed;
}

/** Everything still present for an evaluation (used by tests to prove teardown). */
export async function sandboxResources(docker: DockerCli, evaluationId: string) {
  const out: string[] = [];
  for (const kind of ['container', 'network', 'volume'] as const) {
    for (const f of await list(docker, kind, Number.MAX_SAFE_INTEGER)) {
      if (f.evaluation === evaluationId) out.push(`${kind} ${f.name}`);
    }
  }
  return out;
}
