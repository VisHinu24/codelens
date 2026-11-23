import { z } from 'zod';
import type { StageName, StageStatus } from './stage';
import { EVALUATION_ID } from './queue';
import { UpdateRubricSchema } from './rubric';

/** V1 accepts public repos from these hosts only. */
export const ALLOWED_REPO_HOSTS = ['github.com', 'gitlab.com'] as const;

/** 200 MB upload cap (PRD M1). */
export const MAX_ZIP_BYTES = 200 * 1024 * 1024;

/**
 * Public https GitHub/GitLab repo URL, normalised to `https://host/owner/repo`.
 * Credentials in the URL are rejected so tokens never reach logs or the database.
 */
const tryParseUrl = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return null;
  }
};

export const RepoUrlSchema = z
  .string()
  .trim()
  .refine(
    (value) => {
      // Zod runs refinements even after a failed check, so parse defensively.
      const url = tryParseUrl(value);
      if (!url) return false;
      const segments = url.pathname.split('/').filter(Boolean);
      return (
        url.protocol === 'https:' &&
        !url.username &&
        !url.password &&
        (ALLOWED_REPO_HOSTS as readonly string[]).includes(url.hostname.toLowerCase()) &&
        segments.length >= 2
      );
    },
    { message: 'Must be a public https://github.com or https://gitlab.com repository URL' },
  )
  .transform((value) => {
    const url = new URL(value);
    const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/, '');
    return `https://${url.hostname.toLowerCase()}${path}`;
  });

/** Git branch name. No leading `-` and no `..`, so it can never be read as a git option or path escape. */
export const BranchSchema = z
  .string()
  .regex(/^(?!-)[\w./-]{1,255}$/, 'Invalid branch name')
  .refine((b) => !b.includes('..'), 'Invalid branch name');

export const CommitShaSchema = z.string().regex(/^[0-9a-f]{7,40}$/i, 'Invalid commit SHA');

/**
 * Evaluator-supplied .env values (PRD M3a). Optional: projects are tested without them.
 * Encrypted at rest, injected only into the sandbox at run time, never logged or sent to an LLM.
 */
export const EnvValuesSchema = z
  .record(
    z.string().regex(/^[A-Z][A-Z0-9_]{1,63}$/, 'Env keys are UPPER_SNAKE_CASE'),
    z.string().max(8192),
  )
  .refine((v) => Object.keys(v).length <= 100, 'At most 100 env values');
export type EnvValues = z.infer<typeof EnvValuesSchema>;

/** Body of `PUT /evaluations/:id/env`: re-runs only runtime and API testing with these values. */
export const SetEvaluationEnvSchema = z.strictObject({ env: EnvValuesSchema });

const submitter = {
  submitterName: z.string().trim().min(1).max(200),
  cohortId: z.string().min(1).max(64).optional(),
};

/** JSON body of `POST /evaluations` for a repo URL. */
export const CreateUrlEvaluationSchema = z.strictObject({
  repoUrl: RepoUrlSchema,
  branch: BranchSchema.optional(),
  commitSha: CommitShaSchema.optional(),
  env: EnvValuesSchema.optional(),
  /** Weights for this evaluation instead of the cohort's or org's rubric. */
  rubric: UpdateRubricSchema.optional(),
  ...submitter,
});
export type CreateUrlEvaluation = z.input<typeof CreateUrlEvaluationSchema>;

/** A multipart field holding a JSON value (multipart fields are text). */
const jsonField = (name: string, maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: `${name} must be a JSON object` });
        return z.NEVER;
      }
    });

/** Text fields of the multipart `POST /evaluations` zip upload (file field: `file`). */
export const CreateZipEvaluationFieldsSchema = z.strictObject({
  ...submitter,
  /** Optional .env values as a JSON object string. */
  env: jsonField('env', 200_000).pipe(EnvValuesSchema).optional(),
  /** Optional rubric weights as a JSON object string. */
  rubric: jsonField('rubric', 2_000).pipe(UpdateRubricSchema).optional(),
});

export const EVALUATION_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
] as const;

/** Query of `GET /evaluations`: newest first, paged with `nextCursor`. */
export const ListEvaluationsQuerySchema = z.strictObject({
  status: z.enum(EVALUATION_STATUSES).optional(),
  cohortId: z.string().min(1).max(64).optional(),
  /** Matches the submitter or repository, or the start of the commit. */
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.string().regex(EVALUATION_ID, 'Invalid cursor').optional(),
});

export const EvaluationIdParamsSchema = z.strictObject({
  id: z.string().regex(EVALUATION_ID, 'Invalid evaluation id'),
});

export type EvaluationStatus = (typeof EVALUATION_STATUSES)[number];
export type RunResultValue = 'running' | 'partially_running' | 'failed';

/** One stage in `GET /evaluations/:id`; fields are present when the stage's state has them. */
export type StageView = {
  name: StageName;
  state: StageStatus['status'] | 'pending';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  attempt?: number;
  error?: string;
  reason?: string;
  artefacts?: Record<string, string>;
};

/** Response of `GET /evaluations/:id`. */
export type EvaluationView = {
  id: string;
  status: EvaluationStatus;
  /** Stage currently running, or the last one that ran. */
  stage: StageName | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  stages: StageView[];
  /** Set on a re-run with new env values: stages 1–3 were reused from this evaluation. */
  rerunOf: string | null;
  /** Whether the project ran, once the runtime stage has decided. */
  runResult: RunResultValue | null;
  /** Root cause when the project didn't run. */
  failureReason: string | null;
  /** Weighted total and band once scored (details: GET /evaluations/:id/score). */
  score: { total: number; band: string; redFlags: number } | null;
  submission: {
    id: string;
    submitterName: string;
    source: 'url' | 'zip';
    repoUrl: string | null;
    branch: string | null;
    commitSha: string | null;
    cohortId: string | null;
    /** Names of the evaluator-supplied env values (never the values). */
    envKeys: string[];
  };
};

/** One row of `GET /evaluations`: no storage keys or stage errors. */
export type EvaluationListItem = Pick<
  EvaluationView,
  | 'id'
  | 'status'
  | 'stage'
  | 'createdAt'
  | 'startedAt'
  | 'finishedAt'
  | 'durationMs'
  | 'rerunOf'
  | 'runResult'
  | 'score'
> & {
  stages: Array<Pick<StageView, 'name' | 'state'>>;
  submission: Omit<EvaluationView['submission'], 'envKeys'>;
};

export type EvaluationList = { items: EvaluationListItem[]; nextCursor: string | null };
