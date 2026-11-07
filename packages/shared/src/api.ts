import { z } from 'zod';
import type { StageName, StageStatus } from './stage';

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

const submitter = {
  submitterName: z.string().trim().min(1).max(200),
  cohortId: z.string().min(1).max(64).optional(),
};

/** JSON body of `POST /evaluations` for a repo URL. */
export const CreateUrlEvaluationSchema = z.strictObject({
  repoUrl: RepoUrlSchema,
  branch: BranchSchema.optional(),
  commitSha: CommitShaSchema.optional(),
  ...submitter,
});
export type CreateUrlEvaluation = z.input<typeof CreateUrlEvaluationSchema>;

/** Text fields of the multipart `POST /evaluations` zip upload (file field: `file`). */
export const CreateZipEvaluationFieldsSchema = z.strictObject(submitter);

export const EvaluationIdParamsSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9]{20,32}$/, 'Invalid evaluation id'),
});

export type EvaluationStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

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
  submission: {
    id: string;
    submitterName: string;
    source: 'url' | 'zip';
    repoUrl: string | null;
    branch: string | null;
    commitSha: string | null;
    cohortId: string | null;
  };
};
