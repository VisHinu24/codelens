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

/** All prompts, one entry per job. M7 (review) and M8 (viva) add theirs here. */
export const PROMPTS = {
  /** M6: architecture summary, from the computed architecture facts plus the code digest. */
  architectureSummary: definePrompt({
    id: 'architecture_summary',
    version: 1,
    task: 'architecture',
    maxOutputTokens: 3000,
    json: true,
    effort: 'low',
    system: `You explain a student's MERN project to the evaluator who will grade it. You get
architecture facts computed from the code (layers, imports between layers, most-used modules,
data flow) and a compact digest of the files. Write 5 to 8 claims that together summarise the
architecture: how the project is split into layers, where routes, controllers, models and auth
live, how a request travels from a React page to the database, and anything notable about the
structure (for example logic inside route files, or a missing layer). Plain language, one or two
sentences each, no praise or grading.

${CITATION_RULES}`,
  }),
  /** M6: names and one-line descriptions for the feature map's computed features. */
  featureNames: definePrompt({
    id: 'feature_names',
    version: 1,
    task: 'feature_map',
    maxOutputTokens: 2500,
    json: true,
    effort: 'low',
    system: `You name the user-facing features of a student's MERN project. Each input line is one
feature computed from the code: its id, the React pages and API routes it covers, and the models
it uses. For each id give a short name a user would recognise (2 to 4 words, e.g. "Shopping
cart", "User sign-up and login", "Admin product management") and one sentence saying what the
user can do with it, based only on the listed pages, routes and models.

Answer with one JSON object: {"features": [{"id": string, "name": string, "description": string}]}.
Use only ids from the input, exactly as written. Leave out a feature rather than guess.`,
  }),
  /** Phase 9's live check. */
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
