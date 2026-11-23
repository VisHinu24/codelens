import type { CohortRow } from '@codelens/shared';
import { describe, expect, it } from 'vitest';
import {
  cohortCsv,
  cohortStats,
  csvCell,
  filterCohortRows,
  sortCohortRows,
  unmatchedForLms,
} from './cohort';

const row = (name: string, over: Partial<CohortRow> = {}): CohortRow => ({
  submissionId: name,
  evaluationId: `e-${name}`,
  submitterName: name,
  repoUrl: `https://github.com/acme/${name}`,
  commitSha: 'abc1234',
  studentRef: null,
  status: 'completed',
  runResult: 'running',
  total: 70,
  band: 'good',
  scores: { runnability: 80 },
  redFlags: 0,
  vivaStatus: 'none',
  adjusted: false,
  customWeights: false,
  rerunning: false,
  ...over,
});

describe('cohort table', () => {
  it('sorts missing scores last in both directions', () => {
    const rows = [row('a', { total: 50 }), row('b', { total: null }), row('c', { total: 90 })];
    expect(sortCohortRows(rows, 'total', 'desc').map((r) => r.submitterName)).toEqual([
      'c',
      'a',
      'b',
    ]);
    expect(sortCohortRows(rows, 'total', 'asc').map((r) => r.submitterName)).toEqual([
      'a',
      'c',
      'b',
    ]);
  });

  it('treats a category a run excluded as missing, never 0', () => {
    const rows = [row('a', { scores: {} }), row('b', { scores: { understanding: 10 } })];
    expect(sortCohortRows(rows, 'understanding', 'asc')[0]!.submitterName).toBe('b');
  });

  it('filters by search, run result and band', () => {
    const rows = [
      row('asha', { studentRef: 'roll-17' }),
      row('ben', { runResult: 'failed', band: 'needs_work' }),
      row('cy', { runResult: null, total: null, band: null, status: 'running' }),
    ];
    expect(filterCohortRows(rows, { q: 'ROLL-17' }).map((r) => r.submitterName)).toEqual(['asha']);
    expect(filterCohortRows(rows, { run: 'failed' }).map((r) => r.submitterName)).toEqual(['ben']);
    expect(filterCohortRows(rows, { run: 'pending' }).map((r) => r.submitterName)).toEqual(['cy']);
    expect(filterCohortRows(rows, { band: 'good' })).toHaveLength(1);
  });

  it('computes stats from scored rows', () => {
    const stats = cohortStats([
      row('a', { total: 60, band: 'average' }),
      row('b', { total: 80 }),
      row('c', { total: null, band: null, runResult: 'failed', redFlags: 1 }),
    ]);
    expect(stats).toMatchObject({
      submissions: 3,
      scored: 2,
      median: 70,
      runsAutomatically: 2,
      redFlagged: 1,
      needsReview: 1,
    });
    expect(stats.bands).toMatchObject({ average: 1, good: 1, excellent: 0 });
  });
});

describe('CSV', () => {
  it('neutralises spreadsheet formulas and quotes separators', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe(`"'=HYPERLINK(""http://x"")"`);
    for (const start of ['+1', '-1', '@x', '\tx', '\rx']) {
      expect(csvCell(start).replace(/^"/, '').startsWith("'")).toBe(true);
    }
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell(-5)).toBe('-5');
    expect(csvCell(null)).toBe('');
  });

  it('writes a grade sheet with a BOM, leaving excluded categories blank', () => {
    const csv = cohortCsv([row('=evil', { total: 72.5 })], 'grades');
    expect(csv.charCodeAt(0)).toBe(0xfeff);
    const [head, line] = csv.slice(1).trim().split('\r\n');
    expect(head).toContain('Total');
    expect(line).toContain("'=evil");
    expect(line).toContain('72.5');
    expect(line!.split(',')[8]).toBe('');
  });

  it('exports to an LMS only the students it can match', () => {
    const rows = [
      row('a', { studentRef: 'a@college.edu', total: 81 }),
      row('b', { studentRef: 'roll-9', total: 60 }),
      row('c', { total: 50 }),
      row('d', { studentRef: 'd@college.edu', total: null }),
    ];
    expect(cohortCsv(rows, 'moodle').slice(1).trim().split('\r\n')).toEqual([
      'ID number,Grade',
      'a@college.edu,81',
      'roll-9,60',
    ]);
    expect(cohortCsv(rows, 'classroom').slice(1).trim().split('\r\n')).toEqual([
      'Email Address,Grade',
      'a@college.edu,81',
    ]);
    expect(unmatchedForLms(rows, 'classroom').map((r) => r.submitterName)).toEqual(['b', 'c', 'd']);
  });
});
