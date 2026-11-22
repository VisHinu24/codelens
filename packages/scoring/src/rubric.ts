/**
 * Turns raw category scores into the weighted total: weights from the rubric, categories that
 * don't apply (no viva) excluded and the rest rescaled to 100, evaluator overrides applied, then
 * the band. Pure arithmetic over stored raw scores, so changing weights or overriding a category
 * re-scores without re-running anything.
 */
import { DEFAULT_RUBRIC, SCORE_CATEGORIES, type ScoreCategory } from '@codelens/shared';
import { round1 } from './categories';
import type { CategoryResult, ScoringFinding } from './types';

export type RubricWeights = Partial<Record<ScoreCategory, number>>;
export type RubricThresholds = { excellent: number; good: number; average: number };
export type RubricInput = {
  id: string | null;
  name: string;
  version: number;
  weights: RubricWeights;
  thresholds: RubricThresholds;
};

export const DEFAULT_RUBRIC_INPUT: RubricInput = {
  id: null,
  name: DEFAULT_RUBRIC.name,
  version: DEFAULT_RUBRIC.version,
  weights: { ...DEFAULT_RUBRIC.weights },
  thresholds: { ...DEFAULT_RUBRIC.thresholds },
};

/** PRD: deterministic evidence decides at least 60% of the total. */
export const MIN_DETERMINISTIC_SHARE = 0.6;

/** Categories whose raw score comes from a model rather than the run. */
export const AI_CATEGORIES: readonly ScoreCategory[] = ['understanding'];

/** Why a set of weights can't be used, or null. */
export function weightsProblem(weights: RubricWeights): string | null {
  const total = SCORE_CATEGORIES.reduce((s, c) => s + (weights[c] ?? 0), 0);
  if (total <= 0) return 'At least one weight must be positive.';
  const ai = AI_CATEGORIES.reduce((s, c) => s + (weights[c] ?? 0), 0);
  if (ai / total > 1 - MIN_DETERMINISTIC_SHARE)
    return `AI-graded categories (viva) can carry at most ${Math.round(
      (1 - MIN_DETERMINISTIC_SHARE) * 100,
    )}% of the total, so deterministic evidence decides at least ${
      MIN_DETERMINISTIC_SHARE * 100
    }%.`;
  return null;
}

export type Band = 'excellent' | 'good' | 'average' | 'needs_work';
export const BAND_LABEL: Record<Band, string> = {
  excellent: 'Excellent',
  good: 'Good',
  average: 'Average',
  needs_work: 'Needs work',
};

export function bandOf(total: number, t: RubricThresholds): Band {
  if (total >= t.excellent) return 'excellent';
  if (total >= t.good) return 'good';
  if (total >= t.average) return 'average';
  return 'needs_work';
}

/** A category as stored: its computed raw score, plus the evaluator's override if any. */
export type StoredCategory = Pick<CategoryResult, 'category' | 'applicable' | 'raw' | 'source'> & {
  override: { raw: number; note: string } | null;
};

export type ScoredCategory = StoredCategory & {
  included: boolean;
  /** The raw score that counts: the override when there is one. */
  effectiveRaw: number;
  /** Rubric weight as configured. */
  rubricWeight: number;
  /** Weight after excluding categories that don't apply, out of 100. */
  weight: number;
  /** effectiveRaw × weight / 100. */
  weighted: number;
};

export type ScoreTotal = {
  total: number;
  band: Band;
  categories: ScoredCategory[];
  /** Share of the total decided by deterministic evidence (or the evaluator), 0-1. */
  deterministicShare: number;
  excluded: Array<{ category: ScoreCategory; reason: string }>;
  rubric: Pick<RubricInput, 'id' | 'name' | 'version' | 'weights' | 'thresholds'>;
};

export function combine(
  categories: readonly StoredCategory[],
  rubric: RubricInput,
  reasons: Partial<Record<ScoreCategory, string>> = {},
): ScoreTotal {
  const byCat = new Map(categories.map((c) => [c.category, c]));
  const rows = SCORE_CATEGORIES.map((category) => {
    const c = byCat.get(category) ?? {
      category,
      applicable: false,
      raw: 0,
      source: 'deterministic' as const,
      override: null,
    };
    const rubricWeight = rubric.weights[category] ?? 0;
    // An override makes a category count even when it didn't apply (e.g. an oral viva).
    const included = rubricWeight > 0 && (c.applicable || !!c.override);
    return { ...c, rubricWeight, included, effectiveRaw: c.override?.raw ?? c.raw };
  });
  const totalWeight = rows.filter((r) => r.included).reduce((s, r) => s + r.rubricWeight, 0);
  // Unrounded weights for the sums; rounded ones for display.
  const exact = rows.map((r) => ({
    ...r,
    w: r.included && totalWeight ? (r.rubricWeight * 100) / totalWeight : 0,
  }));
  const scored: ScoredCategory[] = exact.map(({ w, ...r }) => ({
    ...r,
    weight: round1(w),
    weighted: round1((r.effectiveRaw * w) / 100),
  }));
  const total = round1(exact.reduce((s, r) => s + (r.effectiveRaw * r.w) / 100, 0));
  const aiWeight = exact
    .filter((r) => r.included && !r.override && r.source === 'ai')
    .reduce((s, r) => s + r.w, 0);
  return {
    total,
    band: bandOf(total, rubric.thresholds),
    categories: scored,
    deterministicShare: Math.round(100 - aiWeight) / 100,
    excluded: scored
      .filter((r) => !r.included)
      .map((r) => ({
        category: r.category,
        reason:
          r.rubricWeight <= 0
            ? 'Weight is 0 in this rubric.'
            : (reasons[r.category] ?? 'Not applicable to this run.'),
      })),
    rubric: {
      id: rubric.id,
      name: rubric.name,
      version: rubric.version,
      weights: rubric.weights,
      thresholds: rubric.thresholds,
    },
  };
}

// ---------------------------------------------------------------------------------------------

export type RedFlag = {
  kind: 'committed_secret' | 'auth_bypass';
  title: string;
  findingId: string;
};

const SECRET_RULE = /^(committed-env-file$|secret-)/;
const BYPASS_RULES = new Set(['api-login-bypass', 'api-accepts-wrong-password', 'api-unprotected']);
/** For findings stored before rule ids were kept. */
const SECRET_TITLE = /^Committed \S+ file$/;
const BYPASS_TITLE =
  /^(Login bypass with a NoSQL operator|Login accepts a wrong password|Protected route answers without a token)/;

/**
 * Critical security problems shown as a red flag whatever the score (PRD): committed secrets
 * (a committed .env, a live key in the source) and auth bypass found by the API tests (login
 * with an operator or a wrong password, a protected route answering without a token).
 */
export function redFlags(findings: readonly ScoringFinding[]): RedFlag[] {
  const flags: RedFlag[] = [];
  for (const f of findings) {
    if (f.category !== 'security' || f.module === 'M7') continue;
    const rule = f.ruleId ?? '';
    const secret =
      f.severity === 'critical' &&
      (SECRET_RULE.test(rule) || (!rule && SECRET_TITLE.test(f.title)));
    const bypass = BYPASS_RULES.has(rule) || (!rule && BYPASS_TITLE.test(f.title));
    if (secret) flags.push({ kind: 'committed_secret', title: f.title, findingId: f.id });
    else if (bypass) flags.push({ kind: 'auth_bypass', title: f.title, findingId: f.id });
  }
  return flags;
}
