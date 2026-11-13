import { z } from 'zod';
import { PipelineModuleSchema } from './common';
import { EvidenceIdSchema, type EvidenceBundle } from './evidence';

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

/** The six scored rubric categories, plus unscored code quality. */
export const SCORE_CATEGORIES = [
  'runnability',
  'functionality',
  'architecture',
  'security',
  'engineering',
  'understanding',
] as const;
export const ScoreCategorySchema = z.enum(SCORE_CATEGORIES);
export type ScoreCategory = z.infer<typeof ScoreCategorySchema>;

export const FindingCategorySchema = z.enum([...SCORE_CATEGORIES, 'code_quality']);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

export const FindingSourceSchema = z.enum(['deterministic', 'ai']);

export const FindingSchema = z.object({
  id: z.string().min(1),
  module: PipelineModuleSchema,
  category: FindingCategorySchema,
  severity: SeveritySchema,
  title: z.string().min(1),
  detail: z.string(),
  /** Every finding must point at evidence (PRD: 100% evidence coverage). */
  evidence: z.array(EvidenceIdSchema).min(1),
  source: FindingSourceSchema,
  /** The rule that produced it (e.g. `committed-env-file`); scoring groups and flags by it. */
  ruleId: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

/**
 * Whether a finding may count towards the score. Code-quality findings (M2 metrics, the M7 AI
 * review) and similarity signals are informational: shown with severity and evidence, never
 * scored (PRD M7). The scoring stage must filter with this.
 */
export function isScored(finding: Pick<Finding, 'category' | 'module'>): boolean {
  return (
    finding.module !== 'M7' && (SCORE_CATEGORIES as readonly string[]).includes(finding.category)
  );
}

/** Returns evidence IDs a finding cites that don't exist in the bundle. Empty means valid. */
export function findMissingEvidence(finding: Finding, bundle: EvidenceBundle): string[] {
  const known = new Set(bundle.items.map((item) => item.id));
  return finding.evidence.filter((id) => !known.has(id));
}
