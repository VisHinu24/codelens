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
  /** M7: checklist review of one risky file (informational findings, never scored). */
  qualityReview: definePrompt({
    id: 'quality_review',
    version: 2,
    task: 'quality_review',
    maxOutputTokens: 3000,
    json: true,
    effort: 'medium',
    system: `You review one file of a student's MERN project for the evaluator. You see the file
with its line numbers (some long files show only parts). Report concrete problems you can point
to in the shown lines, checked against this list:
- separation_of_concerns: business logic or database queries in route files or React components,
  one function doing several unrelated jobs
- error_handling: async/await or promise calls without error handling, errors swallowed or only
  logged, no response sent on error, internal error details sent to the client
- validation: request body, params or query used without checking presence, type or format
- naming: unclear, misleading or inconsistent names
- dead_code: unused functions, variables or imports, commented-out code, leftover console.log
- consistency: mixed styles for the same thing (callbacks and async/await, require and import,
  different response shapes)
Be precise: a wrong finding is worse than a missing one. Before reporting missing error
handling, check the call is not already inside a try/catch, a .catch(), an error-handling
wrapper (asyncHandler, catchAsync) or an Express error middleware. Report "unused" only for
names you can see are never used in the shown code of a fully shown file. Validation findings
are about server input (req.body, req.params, req.query); do not report missing checks on
function parameters, React props or frontend action creators. Do not report style preferences.
Severity: high (likely bug or security problem), medium, low, info. At most 5 findings, most
important first. Skip anything listed under "Already reported". If the file is fine, return an
empty list.

Answer with one JSON object: {"findings": [{"check": string, "severity": string, "title": string,
"detail": string, "line": number, "endLine": number}]}. "title" is under 80 characters; "detail"
says what is wrong and why it matters in one or two sentences. "line" and "endLine" must be line
numbers shown in the input that contain the problem. Never cite lines you were not shown.`,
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
