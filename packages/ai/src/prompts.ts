/**
 * Fixed prompts. Each has an id and a version; its hash (of the text) is part of the cache key,
 * so editing a prompt never serves answers made with the old one. Prompts are code, reviewed
 * like code: no prompt is built at run time except by filling its input.
 */
import { stableId } from '@codelens/shared';
import type { AiTask } from './routing';

export type PromptDef = {
  id: string;
  version: number;
  task: AiTask;
  system: string;
  maxOutputTokens: number;
  /** The reply must be a JSON object. */
  json: boolean;
  /** Thinking effort. Kept low by default: reasoning tokens count against Groq's 8K tokens/min. */
  effort?: 'low' | 'medium' | 'high';
};

/** Every prompt whose answer becomes report content ends with this. */
export const CITATION_RULES = `Answer with one JSON object: {"claims": [...]}. Each claim is
{"statement": string, "evidence": string[], "refs": [{"file": string, "line": number, "endLine": number}]}.
Rules:
- Every claim cites at least one evidence ID or file reference.
- Cite only evidence IDs and file paths that appear in the input, copied exactly. An evidence ID
  is the whole token at the start of an evidence line, e.g. ev_file_0a1b2c3d4e5f60, nothing more.
- Line numbers must lie inside the ranges shown in the input. Leave "line" out if unsure.
- If the input does not support a claim, leave the claim out. Never guess.`;

export function definePrompt(def: PromptDef) {
  // Everything that changes the answer is in the hash, so a change never hits old cache entries.
  const hash = stableId(
    'p',
    def.id,
    def.version,
    def.system,
    def.maxOutputTokens,
    def.json ? 'json' : 'text',
    def.effort ?? '',
  );
  return Object.freeze({ ...def, hash });
}
export type Prompt = ReturnType<typeof definePrompt>;

/** Phase 9 has one prompt, used by the live check; the M6–M8 phases add theirs here. */
export const PROMPTS = {
  projectOverview: definePrompt({
    id: 'project_overview',
    version: 1,
    task: 'architecture',
    maxOutputTokens: 3000,
    json: true,
    effort: 'low',
    system: `You review a student's MERN project for an evaluator. You get a compact digest of the
code (files, functions with line ranges, routes, models) instead of the source. Describe the
project's structure: its layers, where routes, models and auth live, and how the frontend talks
to the backend. Give 4 to 8 short, factual claims.

${CITATION_RULES}`,
  }),
} as const;
