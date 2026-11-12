/**
 * Grading viva answers (P1). Each answer is scored 0–10 by the large model against the expected
 * answer and the code it is about. An empty answer scores 0 without a call. The student's text
 * is fenced and the model is told it is data, and every grade can be overridden by the evaluator.
 */
import { AiBudgetError, estimateTokens, PROMPTS, type AiRun } from '@codelens/ai';

export type GradeItem = {
  id: string;
  /** The context line the student saw with the question. */
  context?: string;
  question: string;
  expectedAnswer: string;
  /** Numbered code the question is about. */
  code: string;
  answer: string;
};

export type Verdict = 'correct' | 'partial' | 'incorrect' | 'no_answer';

export type Grade = {
  id: string;
  /** 0–10 as the model gave it (0 for no answer). */
  score: number;
  /** score / 10. */
  grade: number;
  verdict: Verdict;
  feedback: string;
  /** `rule` for answers graded without the model (empty answers). */
  source: 'ai' | 'rule';
};

export type GradingResult = {
  grades: Grade[];
  /** Items with no grade, and why (a missing reply item, a budget stop, a provider error). */
  ungraded: Array<{ id: string; reason: string }>;
  calls: number;
  cachedCalls: number;
};

export const MAX_ANSWER_CHARS = 4000;

export const verdictOf = (score: number): Verdict =>
  score >= 7 ? 'correct' : score >= 3 ? 'partial' : 'incorrect';

/** Too little to grade: blank, or no letters at all. */
export const isEmptyAnswer = (a: string) => a.trim().length < 3 || !/\p{L}{2}/u.test(a);

/** The student's text inside its fence, with the fence's own tags defused. */
const fenced = (answer: string) =>
  `<answer>\n${answer.slice(0, MAX_ANSWER_CHARS).replace(/<\/?\s*answer\s*>/gi, (m) => m.replace('<', '‹'))}\n</answer>`;

export function gradeItemText(item: GradeItem) {
  return [
    `### ${item.id}`,
    ...(item.context ? [`Context: ${item.context}`] : []),
    `Question: ${item.question}`,
    `Expected answer: ${item.expectedAnswer}`,
    'Code:',
    item.code,
    'Student answer:',
    fenced(item.answer),
  ].join('\n');
}

/** Packs items into calls that fit `budget` input tokens, at most 5 per call. */
export function gradeBatches(items: readonly GradeItem[], budget: number) {
  const batches: GradeItem[][] = [];
  let cur: GradeItem[] = [];
  let used = 0;
  for (const item of items) {
    let it = item;
    let size = estimateTokens(gradeItemText(it)) + 10;
    // One very long item: trim its code so it fits on its own.
    if (size > budget) {
      const lines = it.code.split('\n');
      while (lines.length > 5 && size > budget) {
        lines.splice(Math.floor(lines.length / 2), 5);
        it = { ...it, code: lines.join('\n') };
        size = estimateTokens(gradeItemText(it)) + 10;
      }
    }
    if (cur.length && (cur.length >= 5 || used + size > budget)) {
      batches.push(cur);
      cur = [];
      used = 0;
    }
    cur.push(it);
    used += size;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

/** Reads one grading reply: known ids only, scores 0–10. */
export function parseGrades(text: string, ids: ReadonlySet<string>) {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let list: unknown;
  try {
    list =
      start >= 0 && end > start
        ? (JSON.parse(text.slice(start, end + 1)) as { grades?: unknown }).grades
        : undefined;
  } catch {
    list = undefined;
  }
  const grades = new Map<string, Grade>();
  if (!Array.isArray(list)) return grades;
  for (const item of list) {
    const v = (item ?? {}) as Record<string, unknown>;
    const id = typeof v.id === 'string' ? v.id.trim() : '';
    const raw = typeof v.score === 'number' ? v.score : Number(v.score);
    if (!ids.has(id) || grades.has(id) || !Number.isFinite(raw) || raw < 0 || raw > 10) continue;
    const score = Math.round(raw);
    grades.set(id, {
      id,
      score,
      grade: score / 10,
      verdict: verdictOf(score),
      feedback:
        typeof v.feedback === 'string' ? v.feedback.replace(/\s+/g, ' ').trim().slice(0, 600) : '',
      source: 'ai',
    });
  }
  return grades;
}

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

export async function gradeAnswers(
  items: readonly GradeItem[],
  ai: { run: AiRun; maxInputPerCall: number },
): Promise<GradingResult> {
  const grades: Grade[] = [];
  const ungraded: GradingResult['ungraded'] = [];
  let calls = 0;
  let cachedCalls = 0;
  const toGrade: GradeItem[] = [];
  for (const item of items) {
    if (isEmptyAnswer(item.answer))
      grades.push({
        id: item.id,
        score: 0,
        grade: 0,
        verdict: 'no_answer',
        feedback: 'No answer given.',
        source: 'rule',
      });
    else toGrade.push(item);
  }

  const budget = ai.maxInputPerCall - estimateTokens(PROMPTS.vivaGrade.system) - 100;
  const ask = async (batch: GradeItem[]) => {
    const reply = await ai.run.ask(PROMPTS.vivaGrade, batch.map(gradeItemText).join('\n\n'));
    calls++;
    if (reply.cached) cachedCalls++;
    return parseGrades(reply.text, new Set(batch.map((b) => b.id)));
  };

  let stopped: string | undefined;
  for (const batch of gradeBatches(toGrade, budget)) {
    if (stopped) {
      for (const b of batch) ungraded.push({ id: b.id, reason: stopped });
      continue;
    }
    try {
      const got = await ask(batch);
      // Items the reply left out get one more try on their own.
      for (const b of batch) {
        let g = got.get(b.id);
        if (!g) g = (await ask([b])).get(b.id);
        if (g) grades.push(g);
        else ungraded.push({ id: b.id, reason: 'The grader returned no grade for this answer' });
      }
    } catch (err) {
      stopped = err instanceof AiBudgetError ? `Budget: ${reasonOf(err)}` : reasonOf(err);
      for (const b of batch) ungraded.push({ id: b.id, reason: stopped });
    }
  }
  const order = new Map(items.map((x, i) => [x.id, i]));
  grades.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  return { grades, ungraded, calls, cachedCalls };
}
