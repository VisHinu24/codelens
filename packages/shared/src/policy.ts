import type { UserRoleName } from './auth';

/**
 * What each role may do. Every API route declares one of these actions; a test fails when a
 * route has none and isn't public. Evaluators are further limited to their own cohorts by the
 * routes themselves.
 */
export const POLICY = {
  /** List, open and start evaluations; re-run and set .env values. */
  'evaluation.read': ['admin', 'evaluator'],
  'evaluation.create': ['admin', 'evaluator'],
  /** Delete an evaluation the user can see. */
  'evaluation.delete': ['admin', 'evaluator'],
  /** Delete submissions and cohorts; erasure requests. */
  'data.delete': ['admin'],
  /** Full report, evidence and traces. */
  'report.read': ['admin', 'evaluator'],
  /** PDF and CSV. */
  'report.export': ['admin', 'evaluator'],
  'share.manage': ['admin', 'evaluator'],
  /** Score overrides and evaluation weights. */
  'score.manage': ['admin', 'evaluator'],
  /** Viva questions, sessions, grade overrides. */
  'viva.manage': ['admin', 'evaluator'],
  'cohort.read': ['admin', 'evaluator'],
  'cohort.manage': ['admin', 'evaluator'],
  'webhook.manage': ['admin'],
  'user.manage': ['admin'],
  'org.manage': ['admin'],
  'audit.read': ['admin', 'evaluator'],
  /** A student's own reports, in the student view. */
  'student.read': ['student'],
  /** Development only: evaluate on GitHub Actions. */
  'dev.remote': ['admin', 'evaluator'],
} as const satisfies Record<string, readonly UserRoleName[]>;

export type PolicyAction = keyof typeof POLICY;

export const can = (role: UserRoleName, action: PolicyAction) =>
  (POLICY[action] as readonly UserRoleName[]).includes(role);
