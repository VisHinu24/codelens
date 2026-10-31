import { describe, expect, it } from 'vitest';
import { BenchmarkFileSchema, type BenchmarkRepo } from './schema';
import { coverage, runRates } from './stats';

const repo = (id: string, extra: Partial<BenchmarkRepo> = {}): BenchmarkRepo => ({
  id,
  repoUrl: `https://github.com/example/${id}`,
  origin: 'student',
  layout: 'split_folders',
  packageManager: 'npm',
  expectedToRun: true,
  knownIssues: [],
  ...extra,
});

describe('benchmark', () => {
  it('rejects duplicate repo URLs', () => {
    const r = repo('a');
    const result = BenchmarkFileSchema.safeParse({
      repos: [r, { ...r, id: 'b', repoUrl: `${r.repoUrl}.git` }],
    });
    expect(result.success).toBe(false);
  });

  it('reports missing layout and package manager coverage', () => {
    const cov = coverage([
      repo('a'),
      repo('b', { packageManager: 'yarn_berry', layout: 'workspaces' }),
    ]);
    expect(cov.missingLayouts).toEqual(['root_server_nested_client', 'single_package']);
    expect(cov.missingPackageManagers).toEqual(['pnpm']);
    expect(cov.gatePassed).toBe(false);
  });

  it('computes auto-run rate over supported repos only', () => {
    const repos = [repo('a'), repo('b'), repo('c'), repo('d', { layout: 'unsupported' })];
    const rates = runRates(repos, [
      { id: 'a', runResult: 'running', assisted: false },
      { id: 'b', runResult: 'running', assisted: true },
      { id: 'c', runResult: 'failed', assisted: false },
      { id: 'd', runResult: 'unsupported', assisted: false },
    ]);
    expect(rates.evaluated).toBe(3);
    expect(rates.autoRunRate).toBeCloseTo(1 / 3);
    expect(rates.assistedRunRate).toBeCloseTo(2 / 3);
  });
});
