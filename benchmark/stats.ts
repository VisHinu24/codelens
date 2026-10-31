import type { BenchmarkRepo, BenchmarkResult } from './schema';

export const TARGET_REPOS = 150;
export const EXIT_GATE_LABELLED = 50;
export const REQUIRED_LAYOUTS = [
  'split_folders',
  'root_server_nested_client',
  'workspaces',
  'single_package',
] as const;
export const REQUIRED_PACKAGE_MANAGERS = ['npm', 'yarn', 'pnpm'] as const;

const count = <T extends string>(values: T[]) =>
  values.reduce<Record<string, number>>((acc, v) => ({ ...acc, [v]: (acc[v] ?? 0) + 1 }), {});

export function coverage(repos: BenchmarkRepo[]) {
  const byLayout = count(repos.map((r) => r.layout));
  // Group yarn classic and berry together for the "npm / yarn / pnpm" coverage check.
  const byPm = count(
    repos.map((r) => (r.packageManager.startsWith('yarn') ? 'yarn' : r.packageManager)),
  );
  return {
    total: repos.length,
    byLayout,
    byPackageManager: byPm,
    byOrigin: count(repos.map((r) => r.origin)),
    expectedToRun: repos.filter((r) => r.expectedToRun).length,
    missingLayouts: REQUIRED_LAYOUTS.filter((l) => !byLayout[l]),
    missingPackageManagers: REQUIRED_PACKAGE_MANAGERS.filter((p) => !byPm[p]),
    gatePassed: repos.length >= EXIT_GATE_LABELLED,
  };
}

/**
 * Auto-run rate (PRD metric): app boots and health check passes with no human input,
 * over supported repos only. Assisted rate also counts AI-fixed / evaluator-assisted runs.
 */
export function runRates(repos: BenchmarkRepo[], results: BenchmarkResult[]) {
  const supported = new Set(repos.filter((r) => r.layout !== 'unsupported').map((r) => r.id));
  const scored = results.filter((r) => supported.has(r.id));
  const running = scored.filter((r) => r.runResult === 'running');
  const auto = running.filter((r) => !r.assisted).length;
  const denom = scored.length || 1;
  return {
    evaluated: scored.length,
    missingResults: [...supported].filter((id) => !results.some((r) => r.id === id)).length,
    autoRunRate: auto / denom,
    assistedRunRate: running.length / denom,
  };
}
