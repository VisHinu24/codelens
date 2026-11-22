/**
 * M8 end to end: pick the code to ask about, ask the large model for questions about it (a few
 * targets per call), keep the ones that pass the checks and pick 10–15 balanced across what,
 * why and what-if. Each question has an expected answer, the code it targets and a difficulty.
 */
import { AiBudgetError, estimateTokens, PROMPTS, type AiRun } from '@codelens/ai';
import type { VivaFeature, VivaInput } from './input';
import {
  applyChecks,
  checkInput,
  questionCode,
  questionsInput,
  selectQuestions,
  validateQuestions,
  type Difficulty,
  type QuestionCandidate,
  type QuestionKind,
  type QuestionRejection,
} from './questions';
import { pickTargets, targetGroups, type Target } from './targets';

export type VivaQuestionOut = {
  position: number;
  kind: QuestionKind;
  difficulty: Difficulty;
  question: string;
  expectedAnswer: string;
  codeRef: { file: string; line: number; endLine: number };
  /** Where the code sits in the app (feature, route, file), shown to the student with the question. */
  context: string;
  /** Numbered code around the cited lines, kept for grading after the source is deleted. */
  code: string;
  target: { id: string; kind: Target['kind']; title: string };
  anchors: string[];
  /** The check pass confirmed the expected answer (`ok`), corrected it (`fixed`), or didn't run. */
  check: 'ok' | 'fixed' | 'unchecked';
  source: 'ai';
};

export type QuestionCall = {
  targets: string[];
  asked: number;
  kept: number;
  rejected: QuestionRejection[];
  parseError?: string;
  cached: boolean;
  /** The check pass over this call's questions. */
  check?: { ok: number; fixed: number; dropped: number; error?: string; cached?: boolean };
};

export type VivaResult =
  | {
      status: 'completed';
      targets: Target[];
      calls: QuestionCall[];
      candidates: number;
      questions: VivaQuestionOut[];
      /** Fewer than 10 questions passed the checks. */
      short?: string;
      stoppedEarly?: string;
    }
  | { status: 'skipped'; reason: string; targets: Target[] }
  | { status: 'failed'; reason: string; targets: Target[]; calls: QuestionCall[] };

export type VivaOptions = {
  ai: { run: AiRun; maxInputPerCall: number } | { off: string };
  /** Questions wanted, 10–15 (default 12). */
  count?: number;
};

/** The feature a target's code belongs to, from M6's feature map. */
export function featureOf(t: Target, all: readonly VivaFeature[] | undefined) {
  // Catch-all groups ("Home page", "Root API") would mislead more than help.
  const features = (all ?? []).filter((f) => f.key !== 'home' && f.key !== 'root');
  if (!features.length) return undefined;
  if (t.kind === 'model') {
    const model = /`([^`]+)`/.exec(t.title)?.[1];
    // The feature that owns the most routes using this model.
    return [...features]
      .filter((f) => model && f.models.includes(model))
      .sort(
        (a, b) => b.routes.filter((r) => r.owned).length - a.routes.filter((r) => r.owned).length,
      )[0];
  }
  // A page's own URL says where it is; entry and auth code serve every feature.
  if (t.kind === 'page' || t.kind === 'entry' || t.kind === 'auth') return undefined;
  return (
    features.find((f) => f.routes.some((r) => r.owned && r.handler.file === t.file)) ??
    features.find((f) => f.pages.some((p) => p.file === t.file))
  );
}

/** The context line: the feature when known, then where the code is. */
export const contextOf = (t: Target, features: readonly VivaFeature[] | undefined) => {
  const f = featureOf(t, features);
  return f ? `${f.name} · ${t.context}` : t.context;
};

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 500);

export async function generateViva(input: VivaInput, opts: VivaOptions): Promise<VivaResult> {
  const targets = pickTargets(input);
  if ('off' in opts.ai) return { status: 'skipped', reason: opts.ai.off, targets };
  if (!targets.length)
    return { status: 'skipped', reason: 'No code found to ask questions about', targets };

  const count = Math.max(10, Math.min(15, opts.count ?? 12));
  // Room for the questions too: the check call sends the same targets plus the questions.
  const system = Math.max(
    estimateTokens(PROMPTS.vivaQuestions.system),
    estimateTokens(PROMPTS.vivaCheck.system),
  );
  const budget = opts.ai.maxInputPerCall - system - 250 - 900;
  const groups = targetGroups(targets, input.fileText, budget);
  // About 4 candidates per 3 targets, so there is room to drop weak ones and still reach `count`.
  const perTarget = Math.max(1.3, (count + 3) / Math.max(1, targets.length));

  const calls: QuestionCall[] = [];
  const candidates: QuestionCandidate[] = [];
  let stopped: string | undefined;
  for (const group of groups) {
    const asked = Math.max(2, Math.min(6, Math.round(group.length * perTarget)));
    try {
      const reply = await opts.ai.run.ask(
        PROMPTS.vivaQuestions,
        questionsInput(input.manifest, group, input.fileText, asked, input.versions),
      );
      const v = validateQuestions(reply.text, group, input.lineCounts, input.fileText);
      const call: QuestionCall = {
        targets: group.map((t) => t.id),
        asked,
        kept: v.questions.length,
        rejected: v.rejected,
        ...(v.parseError ? { parseError: v.parseError } : {}),
        cached: reply.cached,
      };
      calls.push(call);
      // Second pass: each question checked against the code; wrong premises dropped, answers fixed.
      let kept: QuestionCandidate[] = v.questions.map((q) => ({ ...q, check: 'unchecked' }));
      if (v.questions.length) {
        try {
          const checked = await opts.ai.run.ask(
            PROMPTS.vivaCheck,
            checkInput(group, v.questions, input.fileText, input.versions),
          );
          const c = applyChecks(checked.text, v.questions);
          kept = c.kept;
          call.rejected.push(...c.rejected);
          call.kept = kept.length;
          call.check = {
            ok: kept.filter((q) => q.check === 'ok').length,
            fixed: kept.filter((q) => q.check === 'fixed').length,
            dropped: c.rejected.length,
            cached: checked.cached,
            ...(c.parseError ? { error: c.parseError } : {}),
          };
        } catch (err) {
          if (err instanceof AiBudgetError) throw err;
          // The questions stay, marked unchecked.
          call.check = { ok: 0, fixed: 0, dropped: 0, error: reasonOf(err) };
        }
      }
      candidates.push(...kept);
    } catch (err) {
      stopped = reasonOf(err);
      // Nothing yet and not a budget stop: the provider is failing.
      if (!(err instanceof AiBudgetError) && !candidates.length)
        return { status: 'failed', reason: stopped, targets, calls };
      break;
    }
  }

  const titleOf = new Map(targets.map((t) => [t.id, t]));
  const questions = selectQuestions(candidates, count).map((q, i): VivaQuestionOut => {
    const t = titleOf.get(q.target)!;
    return {
      position: i + 1,
      kind: q.kind,
      difficulty: q.difficulty,
      question: q.question,
      expectedAnswer: q.expectedAnswer,
      codeRef: { file: q.file, line: q.line, endLine: q.endLine },
      context: contextOf(t, input.features),
      code: questionCode(input.fileText(q.file) ?? '', q.line, q.endLine),
      target: { id: t.id, kind: t.kind, title: t.title },
      anchors: q.anchors,
      check: q.check ?? 'unchecked',
      source: 'ai',
    };
  });
  return {
    status: 'completed',
    targets,
    calls,
    candidates: candidates.length,
    questions,
    ...(questions.length < 10
      ? { short: `${questions.length} questions passed the checks (10 wanted)` }
      : {}),
    ...(stopped ? { stoppedEarly: stopped } : {}),
  };
}
