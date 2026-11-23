/** The cohort table: one row per submission, from the evaluation that counts. */
import type { PrismaClient } from '@codelens/db';
import {
  COHORT_BANDS,
  SCORE_CATEGORIES,
  type CohortRow,
  type CohortStats,
  type ExportFormat,
  type ScoreCategory,
} from '@codelens/shared';

const ACTIVE = new Set(['queued', 'running']);

/** Reads the table's data for a cohort, oldest submission first. */
export async function loadCohortRows(prisma: PrismaClient, cohortId: string): Promise<CohortRow[]> {
  const submissions = await prisma.submission.findMany({
    where: { cohortId },
    orderBy: { createdAt: 'asc' },
    include: {
      evaluations: {
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: {
          scores: true,
          vivaSessions: { orderBy: { createdAt: 'desc' }, take: 3 },
        },
      },
    },
  });
  return submissions.map((s) => {
    // The newest scored run counts; a re-run in progress keeps the old score on show.
    const e = s.evaluations.find((x) => x.scoredAt) ?? s.evaluations[0] ?? null;
    const scores: Partial<Record<ScoreCategory, number>> = {};
    for (const score of e?.scores ?? []) {
      if (score.included) scores[score.category] = score.overrideRaw ?? score.raw;
    }
    const summary = e?.scoreSummary as { redFlags?: unknown[] } | null | undefined;
    const session = e?.vivaSessions.find((x) => x.status !== 'cancelled');
    return {
      submissionId: s.id,
      evaluationId: e?.id ?? null,
      submitterName: s.submitterName,
      repoUrl: s.repoUrl,
      commitSha: e ? s.commitSha : s.commitSha,
      studentRef: s.studentRef,
      status: e?.status ?? 'queued',
      runResult: e?.runResult ?? null,
      total: e?.scoreTotal ?? null,
      band: e?.scoreBand ?? null,
      scores,
      redFlags: summary?.redFlags?.length ?? 0,
      vivaStatus: session?.status ?? 'none',
      adjusted: !!e?.scores.some((x) => x.overrideRaw !== null),
      customWeights: !!e?.rubricId,
      rerunning: !!e && s.evaluations.some((x) => x.id !== e.id && ACTIVE.has(x.status)),
    };
  });
}

export function cohortStats(rows: readonly CohortRow[]): CohortStats {
  const totals = rows.flatMap((r) => (r.total === null ? [] : [r.total])).sort((a, b) => a - b);
  const mid = (totals.length - 1) / 2;
  const bands = Object.fromEntries(COHORT_BANDS.map((b) => [b, 0])) as CohortStats['bands'];
  for (const r of rows) {
    if (r.band && r.band in bands) bands[r.band as keyof typeof bands]++;
  }
  return {
    submissions: rows.length,
    scored: totals.length,
    runsAutomatically: rows.filter((r) => r.runResult === 'running').length,
    median: totals.length
      ? Math.round(((totals[Math.floor(mid)]! + totals[Math.ceil(mid)]!) / 2) * 10) / 10
      : null,
    redFlagged: rows.filter((r) => r.redFlags > 0).length,
    needsReview: rows.filter((r) => r.redFlags > 0 || r.runResult === 'failed').length,
    bands,
  };
}

export type CohortFilter = { q?: string; run?: string; band?: string };

export function filterCohortRows(rows: readonly CohortRow[], f: CohortFilter) {
  const q = f.q?.toLowerCase();
  return rows.filter(
    (r) =>
      (!q ||
        r.submitterName.toLowerCase().includes(q) ||
        (r.repoUrl ?? '').toLowerCase().includes(q) ||
        (r.studentRef ?? '').toLowerCase().includes(q)) &&
      (!f.run ||
        (f.run === 'pending' ? r.runResult === null && r.total === null : r.runResult === f.run)) &&
      (!f.band || r.band === f.band),
  );
}

const RUN_ORDER: Record<string, number> = { running: 3, partially_running: 2, failed: 1 };

function sortValue(r: CohortRow, sort: string): string | number | null {
  if ((SCORE_CATEGORIES as readonly string[]).includes(sort)) {
    return r.scores[sort as ScoreCategory] ?? null;
  }
  switch (sort) {
    case 'name':
      return r.submitterName.toLowerCase();
    case 'status':
      return r.runResult ? (RUN_ORDER[r.runResult] ?? 0) : null;
    case 'flags':
      return r.redFlags;
    case 'viva':
      return r.vivaStatus;
    default:
      return r.total;
  }
}

/** Missing values always sort last, whichever way the column is sorted. */
export function sortCohortRows(rows: readonly CohortRow[], sort: string, dir: 'asc' | 'desc') {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const x = sortValue(a, sort);
    const y = sortValue(b, sort);
    if (x === null && y === null) return a.submitterName.localeCompare(b.submitterName);
    if (x === null) return 1;
    if (y === null) return -1;
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    return c ? c * sign : a.submitterName.localeCompare(b.submitterName);
  });
}

/** Spreadsheets run cells starting with these as formulas, and names come from students. */
export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return String(value);
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** Excel reads UTF-8 names correctly only with a byte order mark. */
const BOM = String.fromCharCode(0xfeff);
const toCsv = (rows: Array<Array<string | number | null>>) =>
  `${BOM}${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

const RUN_TEXT: Record<string, string> = {
  running: 'Runs',
  partially_running: 'Partly runs',
  failed: 'Does not run',
};
const BAND_TEXT: Record<string, string> = {
  excellent: 'Excellent',
  good: 'Good',
  average: 'Average',
  needs_work: 'Needs work',
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Rows an LMS format has to leave out, because it can't match them to a student. */
export function unmatchedForLms(rows: readonly CohortRow[], format: ExportFormat) {
  if (format === 'grades') return [];
  return rows.filter(
    (r) =>
      r.total === null || !r.studentRef || (format === 'classroom' && !EMAIL.test(r.studentRef)),
  );
}

export function cohortCsv(rows: readonly CohortRow[], format: ExportFormat): string {
  if (format !== 'grades') {
    const left = new Set(unmatchedForLms(rows, format).map((r) => r.submissionId));
    const usable = rows.filter((r) => !left.has(r.submissionId));
    return toCsv([
      format === 'moodle' ? ['ID number', 'Grade'] : ['Email Address', 'Grade'],
      ...usable.map((r) => [r.studentRef, r.total]),
    ]);
  }
  return toCsv([
    [
      'Name',
      'Student reference',
      'Repository',
      'Commit',
      'Run status',
      'Total',
      'Band',
      ...SCORE_CATEGORIES.map((c) => c.charAt(0).toUpperCase() + c.slice(1)),
      'Red flags',
      'Viva',
      'Adjusted',
      'Evaluation id',
    ],
    ...rows.map((r) => [
      r.submitterName,
      r.studentRef,
      r.repoUrl,
      r.commitSha,
      r.runResult ? (RUN_TEXT[r.runResult] ?? r.runResult) : r.status,
      r.total,
      r.band ? (BAND_TEXT[r.band] ?? r.band) : null,
      ...SCORE_CATEGORIES.map((c) => r.scores[c] ?? null),
      r.redFlags,
      r.vivaStatus === 'none' ? 'Not started' : r.vivaStatus.replace(/_/g, ' '),
      r.adjusted ? 'Yes' : 'No',
      r.evaluationId,
    ]),
  ]);
}
