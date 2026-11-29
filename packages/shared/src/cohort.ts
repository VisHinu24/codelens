/** Cohorts, exports, share links and webhooks: request shapes, views and background jobs. */
import { z } from 'zod';
import { BranchSchema, CommitShaSchema, RepoUrlSchema, type RunResultValue } from './api';
import type { ScoreCategory } from './finding';
import { EVALUATION_ID, ORG_ID } from './queue';
import type { RubricWeightsSchema } from './rubric';

export const CohortIdParamsSchema = z.strictObject({
  id: z.string().regex(EVALUATION_ID, 'Invalid cohort id'),
});

export const CreateCohortSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  deadline: z.iso.datetime().nullable().optional(),
  /** Some students may be under 18: no AI processing for this cohort (DPDP Act). */
  includesMinors: z.boolean().optional(),
});
export const UpdateCohortSchema = CreateCohortSchema.partial().refine(
  (v) => v.name !== undefined || v.deadline !== undefined || v.includesMinors !== undefined,
  'Nothing to change',
);

export const MAX_BULK_SUBMISSIONS = 500;
export const BulkSubmissionRowSchema = z.strictObject({
  submitterName: z.string().trim().min(1).max(200),
  repoUrl: RepoUrlSchema,
  branch: BranchSchema.optional(),
  commitSha: CommitShaSchema.optional(),
  studentRef: z.string().trim().min(1).max(200).optional(),
});
/** Rows are checked one by one, so one bad URL doesn't reject the whole file. */
export const BulkSubmissionsSchema = z.strictObject({
  rows: z.array(z.record(z.string(), z.unknown())).min(1).max(MAX_BULK_SUBMISSIONS),
});

export const COHORT_RUN_FILTERS = ['running', 'partially_running', 'failed', 'pending'] as const;
export const COHORT_BANDS = ['excellent', 'good', 'average', 'needs_work'] as const;
export const COHORT_SORTS = ['name', 'status', 'total', 'flags', 'viva'] as const;

export const CohortTableQuerySchema = z.strictObject({
  q: z.string().trim().max(200).optional(),
  run: z.enum(COHORT_RUN_FILTERS).optional(),
  band: z.enum(COHORT_BANDS).optional(),
  sort: z.string().max(20).default('total'),
  dir: z.enum(['asc', 'desc']).default('desc'),
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(500).default(200),
});

export const EXPORT_FORMATS = ['grades', 'moodle', 'classroom'] as const;
export const CohortExportQuerySchema = z.strictObject({
  format: z.enum(EXPORT_FORMATS).default('grades'),
  q: z.string().trim().max(200).optional(),
  run: z.enum(COHORT_RUN_FILTERS).optional(),
  band: z.enum(COHORT_BANDS).optional(),
  sort: z.string().max(20).default('total'),
  dir: z.enum(['asc', 'desc']).default('desc'),
});
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export type CohortRow = {
  submissionId: string;
  evaluationId: string | null;
  submitterName: string;
  repoUrl: string | null;
  commitSha: string | null;
  studentRef: string | null;
  status: string;
  runResult: RunResultValue | null;
  total: number | null;
  band: string | null;
  scores: Partial<Record<ScoreCategory, number>>;
  redFlags: number;
  vivaStatus: string;
  adjusted: boolean;
  customWeights: boolean;
  rerunning: boolean;
};

export type CohortStats = {
  submissions: number;
  scored: number;
  runsAutomatically: number;
  median: number | null;
  redFlagged: number;
  needsReview: number;
  bands: Record<(typeof COHORT_BANDS)[number], number>;
};

export type CohortSummary = {
  id: string;
  name: string;
  deadline: string | null;
  includesMinors: boolean;
  createdAt: string;
  rubric: {
    name: string;
    version: number;
    custom: boolean;
    weights: z.infer<typeof RubricWeightsSchema>;
  };
  stats: CohortStats;
};

export type CohortRescoreView = {
  id: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  total: number;
  done: number;
  failed: number;
} | null;

export const CreateShareSchema = z.strictObject({
  audience: z.enum(['reviewer', 'student']),
  expiresInDays: z.number().int().min(1).max(90).default(30),
});
export const ShareParamsSchema = z.strictObject({
  id: z.string().regex(EVALUATION_ID, 'Invalid evaluation id'),
  shareId: z.string().regex(EVALUATION_ID, 'Invalid share id'),
});
export const ShareTokenParamsSchema = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid link'),
});
export type ShareView = {
  id: string;
  audience: 'reviewer' | 'student';
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  lastViewedAt: string | null;
  viewCount: number;
};

export const WEBHOOK_EVENTS = [
  'evaluation.completed',
  'evaluation.failed',
  'cohort.rescored',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];
export const CreateWebhookSchema = z.strictObject({
  url: z.string().trim().max(500),
  events: z
    .array(z.enum(WEBHOOK_EVENTS))
    .min(1)
    .default([...WEBHOOK_EVENTS]),
});
export const WebhookParamsSchema = z.strictObject({
  id: z.string().regex(EVALUATION_ID, 'Invalid webhook id'),
});
export type WebhookView = {
  id: string;
  url: string;
  events: string[];
  enabled: boolean;
  createdAt: string;
  lastDelivery: { status: string; responseCode: number | null; at: string } | null;
};

/** PDFs, cohort re-scores and webhook deliveries run in the worker, away from sandbox stages. */
export const REPORTS_QUEUE = 'reports';
export const ReportsJobSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('pdf'),
    exportId: z.string().regex(EVALUATION_ID),
    orgId: z.string().regex(ORG_ID),
  }),
  z.object({
    kind: z.literal('cohort_rescore'),
    rescoreId: z.string().regex(EVALUATION_ID),
    orgId: z.string().regex(ORG_ID),
  }),
  z.object({
    kind: z.literal('webhook'),
    deliveryId: z.string().regex(EVALUATION_ID),
    orgId: z.string().regex(ORG_ID),
  }),
  z.object({
    /** Without an evaluation: the daily sweep over every org. With one: purge it now (window 0). */
    kind: z.literal('retention'),
    evaluationId: z.string().regex(EVALUATION_ID).optional(),
  }),
]);
export type ReportsJob = z.infer<typeof ReportsJobSchema>;
