/**
 * Viva questions: what the model is asked, how each question is checked, and how 10–15 are
 * picked. A question is kept only if its target, kind and difficulty are known, it cites lines
 * that exist and were shown, and it names something from that code (a function, file, route,
 * model or variable), so it could only be asked about this project.
 */
import { validateClaim } from '@codelens/ai';
import type { ProjectManifest } from '@codelens/shared';
import { versionsText, type FrameworkVersions } from './input';
import { numbered, targetText, type Target, type TargetKind } from './targets';

export const KINDS = ['what', 'why', 'what_if'] as const;
export type QuestionKind = (typeof KINDS)[number];
export const DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type Difficulty = (typeof DIFFICULTIES)[number];

export type QuestionCandidate = {
  target: string;
  targetKind: TargetKind;
  kind: QuestionKind;
  difficulty: Difficulty;
  question: string;
  expectedAnswer: string;
  file: string;
  line: number;
  endLine: number;
  /** Names from the code the question mentions (why it counts as specific). */
  anchors: string[];
  source: 'ai';
  /** The second pass's verdict: answer confirmed, corrected, or not checked (check failed). */
  check?: 'ok' | 'fixed' | 'unchecked';
};

export type QuestionRejection = { value: unknown; reason: string };

/** Code names that say nothing about this project. */
const GENERIC = new Set(
  `req res next body params query json status send sendStatus app router express mongoose Schema
  model useState useEffect useContext useNavigate useParams useSelector useDispatch async await then
  catch try finally console log error err data props state return const let var function require
  module exports import export default new this true false null undefined id _id String Number
  Boolean Date Array Object Promise map filter find findById findOne save create get post put
  patch delete use listen env process value values type types name length push key response
  request result user users items item token password email if else for while switch case break
  continue typeof instanceof in of class extends super throw js jsx ts tsx`
    .split(/\s+/)
    .filter(Boolean),
);
const IDENT = /[A-Za-z_$][\w$]*/g;
/** A name nobody would use in a generic question: camelCase, PascalCase, snake_case or digits. */
const DISTINCT =
  /^(?=.*[A-Za-z])(?:[a-z$_][\w$]*[A-Z_0-9][\w$]*|[A-Z][a-z0-9]+[A-Z][\w$]*|[A-Z][a-z]{2,}[\w$]*)$/;

/** A Mongoose schema option named in a question (`trim: true`, `timestamps`, a default value). */
const LIBRARY_OPTION =
  /\b(trim|timestamps|lowercase|uppercase|minlength|maxlength)\s*:\s*(true|false|\d+)|\bdefault (empty string|value)s?\b/i;

/** The input of one question call. */
export function questionsInput(
  manifest: ProjectManifest,
  group: readonly Target[],
  fileText: (file: string) => string | undefined,
  count: number,
  versions?: FrameworkVersions,
) {
  const layout = [
    manifest.backend ? `backend ${manifest.backend.dir}` : null,
    manifest.frontend ? `frontend ${manifest.frontend.dir} (${manifest.frontend.tool})` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const models = manifest.models.map((m) => m.name).slice(0, 12);
  return [
    `Write ${count} questions about the targets below${count >= 3 ? ' (at least one what, one why and one what_if)' : ''}.`,
    `Project: MERN, ${layout || manifest.layout}; ${manifest.routes.length} API routes${models.length ? `; models ${models.join(', ')}` : ''}.`,
    versionsText(versions),
    '',
    ...group.map((t) => targetText(t, fileText(t.file) ?? '')),
  ].join('\n');
}

/** Whitespace collapsed; ``name`` (double backticks) becomes `name`. */
const clean = (s: unknown, max: number) =>
  typeof s === 'string'
    ? s
        .replace(/\s+/g, ' ')
        .replace(/``([^`]+)``/g, '`$1`')
        .trim()
        .slice(0, max)
    : '';

const words = (s: string) =>
  new Set(
    s
      .toLowerCase()
      .replace(/[^a-z0-9_$ ]+/g, ' ')
      .split(' ')
      .filter((w) => w.length > 2),
  );
/** Two questions about the same lines of the same file, with words in common. */
function sameSpot(
  a: { file: string; line: number; endLine: number; question: string },
  b: { file: string; line: number; endLine: number; question: string },
) {
  if (a.file !== b.file) return false;
  const overlap = Math.min(a.endLine, b.endLine) - Math.max(a.line, b.line) + 1;
  const smaller = Math.min(a.endLine - a.line, b.endLine - b.line) + 1;
  return overlap >= 0.7 * smaller && similar(a.question, b.question) >= 0.3;
}

function similar(a: string, b: string) {
  const x = words(a);
  const y = words(b);
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / Math.max(1, x.size + y.size - both);
}

/**
 * Names from `t`'s code that `question` mentions: a distinctive identifier (camelCase, PascalCase,
 * snake_case), a code name in backticks that isn't generic, the file name or a route path.
 */
export function anchorsOf(question: string, t: Target, code: string) {
  const ids = new Set(code.match(IDENT) ?? []);
  const found = new Set<string>();
  for (const m of question.matchAll(/`([^`]{1,80})`/g))
    for (const id of m[1]!.match(IDENT) ?? [])
      if (id.length >= 3 && ids.has(id) && !GENERIC.has(id)) found.add(id);
  for (const id of question.match(IDENT) ?? [])
    if (ids.has(id) && !GENERIC.has(id) && DISTINCT.test(id) && id.length >= 4) found.add(id);
  const base = t.file.split('/').pop()!;
  const stem = base.replace(/\.[^.]+$/, '');
  if (question.includes(base) || (stem.length >= 5 && new RegExp(`\\b${stem}\\b`).test(question)))
    found.add(base);
  // Route paths from the target ("POST /api/orders, GET /api/orders/:id → ...").
  for (const m of t.title.matchAll(/\b(?:GET|POST|PUT|PATCH|DELETE|ALL|OPTIONS|HEAD) (\/\S*)/g)) {
    const p = m[1]!.replace(/,$/, '');
    if (p.length > 4 && question.includes(p)) found.add(p);
  }
  return [...found];
}

/** "(lines 54-63)", "on lines 44‑46", "at line 12": a student answering aloud can't know these. */
export const dropLineRefs = (q: string) =>
  q
    .replace(/\s*\((?:on |at )?lines? \d+(?:\s*[-‑–]\s*\d+)?\)/gi, '')
    .replace(/\s+(?:on|at|in) lines? \d+(?:\s*[-‑–]\s*\d+)?/gi, '')
    .replace(/\s+lines? \d+(?:\s*[-‑–]\s*\d+)?/gi, '')
    .replace(/\s+([?,.])/g, '$1');

/** Checks one question reply against the targets it was asked about. */
export function validateQuestions(
  text: string,
  group: readonly Target[],
  lineCounts: ReadonlyMap<string, number>,
  fileText: (file: string) => string | undefined,
): { questions: QuestionCandidate[]; rejected: QuestionRejection[]; parseError?: string } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let list: unknown;
  try {
    list =
      start >= 0 && end > start
        ? (JSON.parse(text.slice(start, end + 1)) as { questions?: unknown }).questions
        : undefined;
  } catch {
    list = undefined;
  }
  if (!Array.isArray(list))
    return { questions: [], rejected: [], parseError: 'The reply has no "questions" array' };

  const byId = new Map(group.map((t) => [t.id, t]));
  const questions: QuestionCandidate[] = [];
  const rejected: QuestionRejection[] = [];
  for (const item of list.slice(0, 12)) {
    const v = (item ?? {}) as Record<string, unknown>;
    const reject = (reason: string) => rejected.push({ value: item, reason });
    const t = byId.get(clean(v.target, 20));
    if (!t) {
      reject('unknown_target');
      continue;
    }
    if (!KINDS.includes(v.kind as QuestionKind)) {
      reject('unknown_kind');
      continue;
    }
    if (!DIFFICULTIES.includes(v.difficulty as Difficulty)) {
      reject('unknown_difficulty');
      continue;
    }
    const question = dropLineRefs(clean(v.question, 400));
    const expectedAnswer = clean(v.expectedAnswer, 1200);
    if (question.length < 15) {
      reject('no_question');
      continue;
    }
    // Asked aloud: a question this long is code read out, not a question.
    if (question.split(' ').length > 50) {
      reject('too_long');
      continue;
    }
    // "Why `trim: true`?", "What does `timestamps: true` add?": library documentation, not this
    // project. The prompt says so, but the model doesn't always follow it.
    // ("When is the default evaluated?" stays: that one is about a real bug, `default: new Date()`.)
    if (
      v.kind !== 'what_if' &&
      LIBRARY_OPTION.test(question) &&
      !/\bwhen\b|evaluat/i.test(question)
    ) {
      reject('library_option');
      continue;
    }
    if (expectedAnswer.length < 20) {
      reject('no_expected_answer');
      continue;
    }
    // No line given: the question is about the whole target.
    const line = typeof v.line === 'number' ? v.line : t.line;
    const endLine =
      typeof v.endLine === 'number' ? v.endLine : v.line === undefined ? t.endLine : line;
    const r = validateClaim(
      { statement: question, refs: [{ file: t.file, line, endLine }] },
      { evidenceIds: new Set(), lineCounts },
    );
    if (!r.ok) {
      reject(r.rejected.problems[0]?.reason ?? 'bad_line');
      continue;
    }
    if (line < t.line || endLine > t.endLine || endLine < line) {
      reject('lines_not_shown');
      continue;
    }
    const code = (fileText(t.file) ?? '')
      .split('\n')
      .slice(t.line - 1, t.endLine)
      .join('\n');
    const anchors = anchorsOf(question, t, code);
    if (!anchors.length) {
      reject('not_specific');
      continue;
    }
    if (questions.some((q) => similar(q.question, question) >= 0.6)) {
      reject('duplicate');
      continue;
    }
    questions.push({
      target: t.id,
      targetKind: t.kind,
      kind: v.kind as QuestionKind,
      difficulty: v.difficulty as Difficulty,
      question,
      expectedAnswer,
      file: t.file,
      line,
      endLine,
      anchors,
      source: 'ai',
    });
  }
  return { questions, rejected };
}

/** The input of one check call: the same targets, then the questions to check. */
export function checkInput(
  group: readonly Target[],
  questions: readonly QuestionCandidate[],
  fileText: (file: string) => string | undefined,
  versions?: FrameworkVersions,
) {
  return [
    versionsText(versions),
    ...group.map((t) => targetText(t, fileText(t.file) ?? '')),
    '',
    '# Questions to check',
    ...questions.map(
      (q, i) =>
        `## c${i + 1} · ${q.target} · ${q.kind} · lines ${q.line}-${q.endLine}\nQuestion: ${q.question}\nExpected answer: ${q.expectedAnswer}`,
    ),
  ].join('\n');
}

export type CheckOutcome = {
  /** Kept questions; `check` says whether the answer was confirmed or corrected. */
  kept: QuestionCandidate[];
  rejected: QuestionRejection[];
  parseError?: string;
};

/**
 * Applies a check reply: "drop" removes the question, "fix" replaces its expected answer.
 * A question the reply doesn't mention is kept as `unchecked`.
 */
export function applyChecks(text: string, questions: readonly QuestionCandidate[]): CheckOutcome {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let list: unknown;
  try {
    list =
      start >= 0 && end > start
        ? (JSON.parse(text.slice(start, end + 1)) as { checks?: unknown }).checks
        : undefined;
  } catch {
    list = undefined;
  }
  const unchecked = questions.map((q) => ({ ...q, check: 'unchecked' as const }));
  if (!Array.isArray(list))
    return { kept: unchecked, rejected: [], parseError: 'The check reply has no "checks" array' };

  const verdicts = new Map<string, Record<string, unknown>>();
  for (const item of list) {
    const v = (item ?? {}) as Record<string, unknown>;
    if (typeof v.id === 'string' && !verdicts.has(v.id.trim())) verdicts.set(v.id.trim(), v);
  }
  const kept: QuestionCandidate[] = [];
  const rejected: QuestionRejection[] = [];
  questions.forEach((q, i) => {
    const v = verdicts.get(`c${i + 1}`);
    const fixed = clean(v?.expectedAnswer, 1200);
    if (v?.verdict === 'drop')
      rejected.push({ value: { ...q, reason: clean(v.reason, 300) }, reason: 'check_dropped' });
    else if (v?.verdict === 'fix' && fixed.length >= 20)
      kept.push({ ...q, expectedAnswer: fixed, check: 'fixed' });
    else if (v?.verdict === 'ok') kept.push({ ...q, check: 'ok' });
    else kept.push({ ...q, check: 'unchecked' });
  });
  return { kept, rejected };
}

const DIFF_ORDER: Record<Difficulty, number> = { easy: 0, medium: 1, hard: 2 };

/**
 * Picks `count` questions (10–15) from the candidates: kinds kept balanced, at most two per
 * target (three if that's the only way to reach 10), near-duplicates dropped, easy first.
 */
export function selectQuestions(cands: readonly QuestionCandidate[], count = 12) {
  const want = Math.max(10, Math.min(15, count));
  const pool: QuestionCandidate[] = [];
  // Questions the check pass confirmed or fixed come before unchecked ones.
  const ordered = [...cands].sort(
    (a, b) => Number(a.check === 'unchecked') - Number(b.check === 'unchecked'),
  );
  for (const c of ordered)
    if (!pool.some((p) => similar(p.question, c.question) >= 0.6 || sameSpot(p, c))) pool.push(c);

  const picked: QuestionCandidate[] = [];
  for (const perTarget of [2, 3]) {
    let progress = true;
    while (picked.length < want && progress) {
      progress = false;
      // The kind with the fewest picks goes next.
      const kinds = [...KINDS].sort(
        (a, b) =>
          picked.filter((p) => p.kind === a).length - picked.filter((p) => p.kind === b).length,
      );
      for (const k of kinds) {
        const next = pool.find(
          (c) =>
            c.kind === k &&
            !picked.includes(c) &&
            picked.filter((p) => p.target === c.target).length < perTarget,
        );
        if (next) {
          picked.push(next);
          progress = true;
          break;
        }
      }
    }
  }
  return picked
    .map((q, i) => ({ q, i }))
    .sort((a, b) => DIFF_ORDER[a.q.difficulty] - DIFF_ORDER[b.q.difficulty] || a.i - b.i)
    .map((x) => x.q);
}

/** The code stored with a question (for grading later, when the source is gone): cited lines ± 3, at most 40. */
export function questionCode(text: string, line: number, endLine: number) {
  const n = text.split('\n').length;
  const from = Math.max(1, line - 3);
  const to = Math.min(n, Math.max(endLine + 3, from), from + 39);
  return numbered(text, from, to);
}
