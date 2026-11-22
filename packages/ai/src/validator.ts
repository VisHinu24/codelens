/**
 * Evidence validator (PRD: every AI claim cites evidence; claims whose file / line / evidence ID
 * don't exist are rejected). A claim is kept only when every citation it makes is real: one
 * made-up citation next to a real one still rejects the claim.
 */
import { EvidenceIdSchema, type EvidenceId, type SourceRef } from '@codelens/shared';
import { z } from 'zod';

/** What the model sends back, before checking. Loose on purpose: checking happens below. */
export const RawClaimSchema = z.object({
  statement: z.string(),
  evidence: z.array(z.string()).default([]),
  refs: z
    .array(
      z.object({
        file: z.string(),
        // Models sometimes write `"line": null` for "no line"; that is not a citation.
        line: z
          .number()
          .nullish()
          .transform((v) => v ?? undefined),
        endLine: z
          .number()
          .nullish()
          .transform((v) => v ?? undefined),
      }),
    )
    .default([]),
});
export type RawClaim = z.infer<typeof RawClaimSchema>;

/** A checked claim. `source: 'ai'` marks it as model output everywhere it is shown. */
export const AiClaimSchema = z.object({
  statement: z.string().min(1),
  evidence: z.array(EvidenceIdSchema),
  refs: z.array(
    z.object({
      file: z.string(),
      line: z.number().int().positive().optional(),
      endLine: z.number().int().positive().optional(),
    }),
  ),
  source: z.literal('ai'),
});
export type AiClaim = z.infer<typeof AiClaimSchema>;

export const REJECT_REASONS = [
  'malformed',
  'empty_statement',
  'no_citation',
  'malformed_evidence_id',
  'unknown_evidence_id',
  'bad_path',
  'unknown_file',
  'line_out_of_range',
  'bad_line_range',
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];

export type Rejection = { reason: RejectReason; citation?: string };
export type RejectedClaim = { claim: unknown; problems: Rejection[] };

/** What the validator checks citations against: the run's evidence IDs and the project files. */
export type ValidationContext = {
  evidenceIds: ReadonlySet<string>;
  /** Line count of each project file (POSIX path relative to the repo root). */
  lineCounts: ReadonlyMap<string, number>;
};

/** Marks any model output as AI-made. */
export const labelAi = <T extends object>(value: T): T & { source: 'ai' } => ({
  ...value,
  source: 'ai',
});

/** `./src/a.js` → `src/a.js`; null for paths that could point outside the project. */
export function normalizeRefPath(file: string): string | null {
  const f = file.trim().replace(/^(\.\/)+/, '');
  if (!f || f.includes('\\') || f.includes('\0')) return null;
  if (f.startsWith('/') || /^[A-Za-z]:/.test(f) || /^[a-z]+:\/\//i.test(f)) return null;
  if (f.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) return null;
  return f;
}

const isLine = (n: number | undefined, max: number) =>
  n !== undefined && Number.isInteger(n) && n >= 1 && n <= max;

function checkRef(ref: RawClaim['refs'][number], ctx: ValidationContext): Rejection | SourceRef {
  const citation = `${ref.file}${ref.line !== undefined ? `:${ref.line}` : ''}${ref.endLine !== undefined ? `-${ref.endLine}` : ''}`;
  const file = normalizeRefPath(ref.file);
  if (!file) return { reason: 'bad_path', citation };
  const lines = ctx.lineCounts.get(file);
  if (lines === undefined) return { reason: 'unknown_file', citation };
  if (ref.line === undefined && ref.endLine !== undefined)
    return { reason: 'bad_line_range', citation };
  if (ref.line !== undefined && !isLine(ref.line, lines))
    return { reason: 'line_out_of_range', citation };
  if (ref.endLine !== undefined && (!isLine(ref.endLine, lines) || ref.endLine < ref.line!))
    return { reason: 'bad_line_range', citation };
  return {
    file,
    ...(ref.line !== undefined ? { line: ref.line } : {}),
    ...(ref.endLine !== undefined ? { endLine: ref.endLine } : {}),
  };
}

/** Checks one claim. Returns the labelled claim, or every problem found. */
export function validateClaim(
  input: unknown,
  ctx: ValidationContext,
): { ok: true; claim: AiClaim } | { ok: false; rejected: RejectedClaim } {
  const parsed = RawClaimSchema.safeParse(input);
  if (!parsed.success)
    return { ok: false, rejected: { claim: input, problems: [{ reason: 'malformed' }] } };
  const raw = parsed.data;
  const problems: Rejection[] = [];
  if (!raw.statement.trim()) problems.push({ reason: 'empty_statement' });
  if (raw.evidence.length === 0 && raw.refs.length === 0) problems.push({ reason: 'no_citation' });

  const evidence: EvidenceId[] = [];
  for (const id of raw.evidence) {
    if (!EvidenceIdSchema.safeParse(id).success)
      problems.push({ reason: 'malformed_evidence_id', citation: id });
    else if (!ctx.evidenceIds.has(id))
      problems.push({ reason: 'unknown_evidence_id', citation: id });
    else evidence.push(id);
  }
  const refs: SourceRef[] = [];
  for (const ref of raw.refs) {
    const r = checkRef(ref, ctx);
    if ('reason' in r) problems.push(r);
    else refs.push(r);
  }
  if (problems.length) return { ok: false, rejected: { claim: input, problems } };
  return { ok: true, claim: labelAi({ statement: raw.statement.trim(), evidence, refs }) };
}

export type ValidationResult = {
  accepted: AiClaim[];
  rejected: RejectedClaim[];
  /** Set when the reply as a whole wasn't the expected JSON. */
  parseError?: string;
};

export function validateClaims(claims: unknown[], ctx: ValidationContext): ValidationResult {
  const out: ValidationResult = { accepted: [], rejected: [] };
  for (const c of claims) {
    const r = validateClaim(c, ctx);
    if (r.ok) out.accepted.push(r.claim);
    else out.rejected.push(r.rejected);
  }
  return out;
}

/** Pulls `{"claims": [...]}` out of a model reply (tolerates code fences and text around it). */
export function parseClaimsReply(text: string): { claims: unknown[] } | { error: string } {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { error: 'No JSON object in the reply' };
  let json: unknown;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch (e) {
    return { error: `Invalid JSON: ${(e as Error).message.slice(0, 120)}` };
  }
  const claims = (json as { claims?: unknown }).claims;
  if (!Array.isArray(claims)) return { error: 'The reply has no "claims" array' };
  return { claims };
}

/** Parse + validate a whole reply. A reply that isn't JSON yields no claims and a parse error. */
export function validateReply(text: string, ctx: ValidationContext): ValidationResult {
  const parsed = parseClaimsReply(text);
  if ('error' in parsed) return { accepted: [], rejected: [], parseError: parsed.error };
  return validateClaims(parsed.claims, ctx);
}

/** Line counts for a project's files, from any tree that can list and read them. */
export async function lineCountsOf(tree: {
  files: readonly string[];
  read(path: string): Promise<string | null>;
}): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const file of tree.files) {
    const text = await tree.read(file);
    if (text !== null) counts.set(file, text.length === 0 ? 0 : text.split('\n').length);
  }
  return counts;
}
