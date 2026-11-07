import type { GitSignals } from '@codelens/shared';
import { runGit } from './git';

const MAX_COMMITS = 2000;
const DAY_MS = 24 * 3600 * 1000;

/** Generated files would swamp the numbers, so they're excluded. */
const EXCLUDES = [
  ':(glob,exclude)**/node_modules/**',
  ':(glob,exclude)**/package-lock.json',
  ':(glob,exclude)**/yarn.lock',
  ':(glob,exclude)**/pnpm-lock.yaml',
  ':(glob,exclude)**/dist/**',
  ':(glob,exclude)**/build/**',
];

type Commit = { email: string; name: string; at: number; insertions: number };

export function parseGitLog(output: string): Commit[] {
  const commits: Commit[] = [];
  for (const record of output.split('\x1e')) {
    const lines = record.split('\n');
    const head = lines.shift();
    if (!head?.trim()) continue;
    const [name = '', email = '', at = '0'] = head.split('\x1f');
    let insertions = 0;
    for (const line of lines) {
      const m = line.match(/^(\d+|-)\t(\d+|-)\t/);
      if (m && m[1] !== '-') insertions += Number(m[1]);
    }
    commits.push({ name, email: email.toLowerCase(), at: Number(at) * 1000, insertions });
  }
  return commits;
}

export function computeSignals(commits: Commit[], totalCommits: number): GitSignals | undefined {
  if (commits.length === 0) return undefined;
  const times = commits.map((c) => c.at);
  const first = Math.min(...times);
  const last = Math.max(...times);
  const total = commits.reduce((n, c) => n + c.insertions, 0);
  const largest = Math.max(...commits.map((c) => c.insertions));
  const lastDay = commits
    .filter((c) => c.at >= last - DAY_MS)
    .reduce((n, c) => n + c.insertions, 0);

  const byAuthor = new Map<string, { name: string; commits: number }>();
  for (const c of commits) {
    const key = c.email || c.name;
    const a = byAuthor.get(key) ?? { name: c.name, commits: 0 };
    a.commits++;
    byAuthor.set(key, a);
  }

  const spanDays = Math.round(((last - first) / DAY_MS) * 10) / 10;
  const largestCommitShare = total ? largest / total : 0;
  const lastDayShare = total ? lastDay / total : 0;
  const flags: GitSignals['flags'] = [];
  if (totalCommits === 1) flags.push('single_commit');
  else if (largestCommitShare >= 0.6 && total >= 200) flags.push('bulk_commit');
  if (totalCommits > 1 && spanDays >= 2 && lastDayShare >= 0.6) flags.push('last_minute');

  const round = (n: number) => Math.round(n * 1000) / 1000;
  return {
    commitCount: totalCommits,
    authorCount: byAuthor.size,
    topAuthors: [...byAuthor.values()].sort((a, b) => b.commits - a.commits).slice(0, 10),
    firstCommitAt: new Date(first).toISOString(),
    lastCommitAt: new Date(last).toISOString(),
    spanDays,
    totalInsertions: total,
    largestCommitShare: round(largestCommitShare),
    lastDayShare: round(lastDayShare),
    flags,
    truncated: totalCommits > commits.length,
  };
}

/** Commit count, authors, time spread and bulk/last-minute patterns for HEAD's history. */
export async function collectGitSignals(repoDir: string): Promise<GitSignals | undefined> {
  const git = (args: string[]) => runGit(args, { cwd: repoDir, timeoutMs: 60_000 });
  const total = Number((await git(['rev-list', '--count', 'HEAD'])).trim());
  const log = await git([
    'log',
    '--no-merges',
    `--max-count=${MAX_COMMITS}`,
    '--format=%x1e%an%x1f%ae%x1f%at',
    '--numstat',
    'HEAD',
    '--',
    '.',
    ...EXCLUDES,
  ]);
  return computeSignals(parseGitLog(log), total);
}
