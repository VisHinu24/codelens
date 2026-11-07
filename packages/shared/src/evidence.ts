import { z } from 'zod';
import { SourceRefSchema } from './common';

export const EVIDENCE_KINDS = ['file', 'log', 'api_trace', 'tool'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** `ev_<kind>_<14 hex chars>`. The AI layer must cite these IDs; the validator rejects unknown ones. */
export const EvidenceIdSchema = z.string().regex(/^ev_(file|log|api_trace|tool)_[0-9a-f]{14}$/);
export type EvidenceId = z.infer<typeof EvidenceIdSchema>;

/**
 * Stable 53-bit hash (cyrb53). Pure JS so it works in Node and the browser.
 * Not cryptographic: it only needs to give the same ID for the same input on every run.
 */
function cyrb53(input: string, seed = 0): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** Short deterministic id, e.g. `stableId('r', 'GET', '/api/users')` → `r_1a2b3c4d5e6f70`. */
export function stableId(prefix: string, ...parts: Array<string | number>): string {
  return `${prefix}_${cyrb53(parts.join('\u0000')).toString(16).padStart(14, '0')}`;
}

/**
 * Builds a deterministic evidence ID from the parts that identify the evidence
 * (e.g. file path + line range, or log key + line). Same parts → same ID across re-runs.
 */
export function makeEvidenceId(kind: EvidenceKind, ...parts: Array<string | number>): EvidenceId {
  const hash = cyrb53(`${kind}\u0000${parts.join('\u0000')}`)
    .toString(16)
    .padStart(14, '0');
  return `ev_${kind}_${hash}`;
}

const base = { id: EvidenceIdSchema, stage: z.string(), summary: z.string().optional() };

export const EvidenceSchema = z.discriminatedUnion('kind', [
  z.object({
    ...base,
    kind: z.literal('file'),
    ref: SourceRefSchema,
    snippet: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal('log'),
    /** Object-storage key under `{org}/{evaluation}/logs/`. */
    logKey: z.string(),
    lines: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]),
    excerpt: z.string().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal('api_trace'),
    traceKey: z.string(),
    /** Index of the request in `api-traces.jsonl`. */
    traceIndex: z.number().int().nonnegative(),
    method: z.string(),
    path: z.string(),
    status: z.number().int().optional(),
  }),
  z.object({
    ...base,
    kind: z.literal('tool'),
    tool: z.string(),
    outputKey: z.string(),
    ruleId: z.string().optional(),
    ref: SourceRefSchema.optional(),
  }),
]);
export type Evidence = z.infer<typeof EvidenceSchema>;

/** Everything stages 1–5 produced, with stable IDs the AI layer must cite. */
export const EvidenceBundleSchema = z
  .object({
    evaluationId: z.string(),
    commitSha: z.string().optional(),
    items: z.array(EvidenceSchema),
  })
  .superRefine((bundle, ctx) => {
    const seen = new Set<string>();
    bundle.items.forEach((item, i) => {
      if (seen.has(item.id)) {
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate evidence id ${item.id}`,
          path: ['items', i, 'id'],
        });
      }
      seen.add(item.id);
    });
  });
export type EvidenceBundle = z.infer<typeof EvidenceBundleSchema>;
