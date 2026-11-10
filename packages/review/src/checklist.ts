/**
 * The checklist review of one file: what the model is shown (numbered lines, windows for long
 * files) and how its answer is checked. A finding is kept only if its check and severity are
 * known and its lines exist and were shown to the model.
 */
import { estimateTokens, PROMPTS, validateClaim } from '@codelens/ai';
import type { Severity } from '@codelens/shared';
import type { FunctionInfo } from '@codelens/understanding';
import { reasonText, type RiskFile } from './risk';

export const CHECKS = [
  'separation_of_concerns',
  'error_handling',
  'validation',
  'naming',
  'dead_code',
  'consistency',
] as const;
export type Check = (typeof CHECKS)[number];

export const CHECK_LABEL: Record<Check, string> = {
  separation_of_concerns: 'Separation of concerns',
  error_handling: 'Error handling',
  validation: 'Validation',
  naming: 'Naming',
  dead_code: 'Dead code',
  consistency: 'Consistency',
};

const SEVERITIES: readonly Severity[] = ['high', 'medium', 'low', 'info'];
const MAX_LINE = 200;
const HEAD_LINES = 25;
const WINDOW = 90;

export type ReviewView = {
  file: string;
  text: string;
  /** Line ranges the model saw (inclusive). */
  shown: Array<[number, number]>;
  partial: boolean;
};

const numbered = (lines: string[], from: number, to: number) =>
  lines
    .slice(from - 1, to)
    .map(
      (l, i) =>
        `${String(from + i).padStart(4)} | ${l.length > MAX_LINE ? `${l.slice(0, MAX_LINE)} …` : l}`,
    )
    .join('\n');

function merge(ranges: Array<[number, number]>) {
  const out: Array<[number, number]> = [];
  for (const r of [...ranges].sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
    else out.push([...r]);
  }
  return out;
}

/**
 * The file as the model sees it, within `maxTokens`. A long file shows its first lines (imports)
 * and its most complex functions, each capped at 90 lines, as many as fit.
 */
export function reviewView(
  risk: RiskFile,
  text: string,
  functions: readonly FunctionInfo[],
  already: readonly string[],
  maxTokens: number,
): ReviewView {
  const lines = text.split('\n');
  const n = lines.length;
  const head = [
    `# File: ${risk.file} (${n} lines, ${risk.layer})`,
    `Picked for review: ${risk.reasons.map(reasonText).join(', ')}`,
    ...(already.length
      ? ['Already reported (skip these):', ...already.slice(0, 10).map((a) => `- ${a}`)]
      : []),
  ].join('\n');
  const budget = maxTokens - estimateTokens(head) - 50;
  const whole = numbered(lines, 1, n);
  if (estimateTokens(whole) <= budget)
    return { file: risk.file, text: `${head}\n\n${whole}`, shown: [[1, n]], partial: false };

  const candidates: Array<[number, number]> = [[1, Math.min(n, HEAD_LINES)]];
  for (const f of [...functions]
    .filter((x) => x.file === risk.file)
    .sort((a, b) => b.complexity - a.complexity)) {
    const start = Math.max(1, f.line);
    candidates.push([start, Math.min(n, start + Math.min(f.lines, WINDOW) - 1)]);
  }
  // No functions found: walk the file in windows from the top.
  if (candidates.length === 1)
    for (let s = HEAD_LINES + 1; s <= n; s += WINDOW)
      candidates.push([s, Math.min(n, s + WINDOW - 1)]);

  let shown: Array<[number, number]> = [];
  for (const c of candidates) {
    const next = merge([...shown, c]);
    const size = next.reduce((t, [a, b]) => t + estimateTokens(numbered(lines, a, b)) + 8, 0);
    if (size > budget) continue;
    shown = next;
  }
  const parts: string[] = [];
  let prev = 0;
  for (const [a, b] of shown) {
    if (a > prev + 1) parts.push(`     … lines ${prev + 1}-${a - 1} not shown …`);
    parts.push(numbered(lines, a, b));
    prev = b;
  }
  if (prev < n) parts.push(`     … lines ${prev + 1}-${n} not shown …`);
  return { file: risk.file, text: `${head}\n\n${parts.join('\n')}`, shown, partial: true };
}

export type ReviewFinding = {
  file: string;
  check: Check;
  severity: Severity;
  title: string;
  detail: string;
  line: number;
  endLine: number;
  source: 'ai';
};

export type ReviewRejection = { value: unknown; reason: string };

const clean = (s: unknown, max: number) =>
  typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '';

/** Checks a review reply for `view`: known check and severity, real lines that were shown. */
export function validateReview(
  text: string,
  view: ReviewView,
  lineCounts: ReadonlyMap<string, number>,
): { findings: ReviewFinding[]; rejected: ReviewRejection[]; parseError?: string } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let list: unknown;
  try {
    list =
      start >= 0 && end > start
        ? (JSON.parse(text.slice(start, end + 1)) as { findings?: unknown }).findings
        : undefined;
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list))
    return { findings: [], rejected: [], parseError: 'The reply has no "findings" array' };

  const findings: ReviewFinding[] = [];
  const rejected: ReviewRejection[] = [];
  const seen = new Set<string>();
  for (const item of list.slice(0, 10)) {
    const v = (item ?? {}) as Record<string, unknown>;
    const reject = (reason: string) => rejected.push({ value: item, reason });
    if (!CHECKS.includes(v.check as Check)) {
      reject('unknown_check');
      continue;
    }
    if (!SEVERITIES.includes(v.severity as Severity)) {
      reject('unknown_severity');
      continue;
    }
    const title = clean(v.title, 120);
    if (title.length < 4) {
      reject('no_title');
      continue;
    }
    const line = v.line;
    const endLine = v.endLine ?? v.line;
    // The same rules as every AI citation (file exists, lines inside it), using the file reviewed.
    const ref = { file: view.file, line, endLine };
    const r = validateClaim(
      { statement: title, refs: [ref] },
      { evidenceIds: new Set(), lineCounts },
    );
    if (!r.ok || typeof line !== 'number' || typeof endLine !== 'number') {
      reject(r.ok ? 'no_line' : (r.rejected.problems[0]?.reason ?? 'bad_line'));
      continue;
    }
    // And the lines must be ones the model was shown, not guessed.
    if (!view.shown.some(([a, b]) => line >= a && endLine <= b)) {
      reject('lines_not_shown');
      continue;
    }
    const key = `${v.check}:${line}`;
    if (seen.has(key)) {
      reject('duplicate');
      continue;
    }
    seen.add(key);
    findings.push({
      file: view.file,
      check: v.check as Check,
      severity: v.severity as Severity,
      title,
      detail: clean(v.detail, 600),
      line,
      endLine,
      source: 'ai',
    });
  }
  return { findings, rejected };
}

/** Input budget for one review call. */
export const reviewBudget = (maxInputPerCall: number) =>
  maxInputPerCall - estimateTokens(PROMPTS.qualityReview.system) - 150;
