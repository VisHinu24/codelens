/** Live viva (M8, P1): grading job and the API's request and response shapes. */
import { z } from 'zod';
import { EVALUATION_ID, ORG_ID } from './queue';

/** Grading runs in the worker, on its own queue, after a session is submitted. */
export const VIVA_GRADING_QUEUE = 'viva-grading';
export const VivaGradingJobSchema = z.object({
  sessionId: z.string().regex(EVALUATION_ID, 'Invalid session id'),
  orgId: z.string().regex(ORG_ID, 'Invalid org id'),
});
export type VivaGradingJob = z.infer<typeof VivaGradingJobSchema>;

export const VIVA_KINDS = ['what', 'why', 'what_if'] as const;
export type VivaKind = (typeof VIVA_KINDS)[number];
export const VIVA_MAX_ANSWER_CHARS = 4000;
/** Answers saved up to this long after the deadline still count (network, slow submit). */
export const VIVA_GRACE_MS = 30_000;
/** A link not opened within this long stops working. */
export const VIVA_LINK_TTL_MS = 7 * 24 * 3600 * 1000;

export const CreateVivaSessionSchema = z.strictObject({
  timeLimitMinutes: z.number().int().min(5).max(180).default(30),
  /** Cancel an existing session (its answers and grades are cleared). */
  replace: z.boolean().default(false),
});

/** The student's link token: 32 random bytes, base64url. */
export const VivaTokenParamsSchema = z.strictObject({
  token: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid link'),
});

export const SaveVivaAnswersSchema = z.strictObject({
  answers: z.record(z.string().min(1).max(40), z.string().max(VIVA_MAX_ANSWER_CHARS)),
});

export const VivaQuestionParamsSchema = z.strictObject({
  id: z.string().regex(EVALUATION_ID, 'Invalid evaluation id'),
  questionId: z.string().regex(EVALUATION_ID, 'Invalid question id'),
});

/** `grade: null` removes the override, so the AI grade is used again. */
export const OverrideVivaGradeSchema = z.strictObject({
  grade: z.number().min(0).max(1).nullable(),
  note: z.string().trim().max(1000).optional(),
});
