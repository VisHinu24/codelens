# Phase 9: AI layer foundation

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), sections "AI quality and cost" and "Privacy and compliance".
Builds the base every AI stage (M6 understanding, M7 review, M8 viva) uses. No AI stage runs in the pipeline yet; those come with their own phases. Tick each box when it's done. Don't start Phase 10 until the exit gate passes.

---

## Checklist

- [x] LLM provider abstraction (Claude behind an interface; swappable): `LlmProvider` with Groq, Claude and a fake provider for tests
- [x] Model routing: small model for summaries / request generation, large model for architecture, review, viva
- [x] Temperature 0, fixed prompts, cache by commit hash (Claude takes no temperature; see below)
- [x] Token budget ≤ 400k input per run; AST-metadata summaries instead of raw code
- [x] **Evidence validator:** reject any AI claim whose file/line/evidence ID doesn't exist
- [x] All AI output labelled `source: ai`
- [ ] Zero-data-retention terms confirmed with provider: **your step**, see "Data retention" below

---

## Exit gate 9

- [x] **Validator blocks 100% of fabricated citations in a test set**: passed, 4607/4607 blocked across 65 repos, 1511/1511 real citations accepted
- [x] **Cost per run tracked**: every call is recorded with tokens and list-price cost. Live check on 5 repos: $0.0049 in total at list price (about $0.001 per overview call; $0 on Groq's free tier), second run fully from the cache

**Test set** (`npm run bench:ai`): built per benchmark repo from its own static analysis (files, line counts, functions, routes, evidence IDs), so every case is realistic. Real citations must pass; every made-up one must be rejected.

| Made-up citation      | Example                                                        | Blocked       |
| --------------------- | -------------------------------------------------------------- | ------------- |
| unknown_evidence_id   | well-formed `ev_file_…` that the run never produced            | 195/195       |
| tampered_evidence_id  | a real ID with its last character changed                      | 194/194       |
| foreign_evidence_id   | a real ID from another repo's run                              | 192/192       |
| malformed_evidence_id | `ev_file_123`, `EV_FILE_…`, `ev_secret_…`, `evidence-1`, empty | 325/325       |
| invented_file         | `server/routes/paymentGatewayController.js` next to real files | 195/195       |
| wrong_extension       | `auth.ts` when the file is `auth.js`                           | 195/195       |
| path_escape           | `../x`, `/x`, `a\b.js`, `C:/repo/x`, `dir/../../x`             | 971/971       |
| line_past_end         | last line + 1, last line + 250                                 | 520/520       |
| line_not_positive     | line 0, -3, 1.5                                                | 780/780       |
| reversed_range        | `line: 40, endLine: 1`                                         | 260/260       |
| range_past_end        | `endLine` past the end of the file                             | 260/260       |
| real_plus_fake        | a real evidence ID plus a made-up line or ID in the same claim | 520/520       |
| **Total**             |                                                                | **4607/4607** |

Real citations (must be accepted): evidence IDs from the run (with their file and lines), function line ranges, whole files: 1511/1511 accepted.

---

## How it works (`packages/ai`)

**Providers** (`LlmProvider.complete({ model, system, prompt, maxOutputTokens, json })`):

| Provider         | Notes                                                                                                                                                                                                                                                      |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `groq` (default) | OpenAI-compatible API. `temperature: 0`, `seed: 0`, JSON mode. On 429 waits the time Groq asks for (`retry-after`, `x-ratelimit-reset-tokens`) and retries; 5xx retried too                                                                                |
| `anthropic`      | Official SDK. Current Claude models reject sampling settings, so no temperature: determinism comes from fixed prompts + the cache. Server-side fallbacks on (`fallbacks: "default"`) so a declined request is retried on a fallback model in the same call |
| `fake`           | Scripted replies for tests                                                                                                                                                                                                                                 |

**Config** (`aiConfigFromEnv`): `AI_PROVIDER` (`groq` / `anthropic` / `none`); without it, Groq is used when `GROQ_API_KEY` is set, otherwise AI is off. Models, run budget and per-call limit can be overridden (`.env.example`).

**Routing** (`TASK_TIER`): `file_summary`, `request_generation` → small model; `architecture`, `feature_map`, `quality_review`, `viva` → large model.

| Provider  | Small                | Large                 | Per-call input limit                                |
| --------- | -------------------- | --------------------- | --------------------------------------------------- |
| groq      | `openai/gpt-oss-20b` | `openai/gpt-oss-120b` | 4,500 (free tier: 8,000 tokens/min, input + output) |
| anthropic | `claude-haiku-5-5`   | `claude-opus-5-5`     | 100,000                                             |

**Fixed prompts** (`prompts.ts`): each prompt has an id, a version and a hash of its text. Prompts are constants in code; at run time only their input is filled in. Every prompt whose answer becomes report content ends with the same citation rules and asks for `{"claims": [{statement, evidence[], refs[]}]}`.

**Cache** (`cache.ts`): key = commit SHA + provider + model + prompt hash + input. The same commit evaluated again makes no new calls and gets the same answers. Changing a prompt's text, the model or the input misses the cache. Only complete answers are stored (a cut-off or refused reply is retried next time). Stores: memory, files (benchmark), object storage (`{org}/ai-cache/`, `aiCachePrefix`).

**Budget and cost** (`budget.ts`, `run.ts`): `createAiRun` is one evaluation's AI session. Before each call it estimates the input (about 3.5 characters per token) and refuses, before sending, a call over the per-call limit or one that would take the run past 400k input tokens. Each call goes in the ledger: task, prompt, model, cached or not, tokens, list-price cost. `run.usage()` gives the per-run totals (calls, cached calls, tokens in/out, cost, per model); the AI stages will save it as `ai/usage.json` (`artefactKeys(...).aiFile`). Prices are in `pricing.ts`; on Groq's free tier the bill is $0, and the list price shows what a paid plan would cost.

**Digest instead of raw code** (`digest.ts`): per file, its imports, functions with line ranges and complexity, routes (method, path, line, middleware, handler), models (fields, required, unique, refs), pages and frontend API calls; then the evidence IDs the deterministic stages produced. `digestChunks` splits it under the per-call limit, repeating the project header in each chunk. Across the 65 repos the digest is **11% of the raw source** (452k vs 4.2M tokens in total) and **84k tokens for the largest repo**, well under the 400k budget.

**Evidence validator** (`validator.ts`): `validateReply(text, { evidenceIds, lineCounts })` parses the reply and checks every claim:

| Check        | Rejected when                                                                                               |
| ------------ | ----------------------------------------------------------------------------------------------------------- |
| Shape        | not `{statement, evidence[], refs[]}`; empty statement; no citation at all                                  |
| Evidence ID  | not `ev_<kind>_<14 hex>`, or not produced by this run                                                       |
| File         | absolute, contains `..`, `.`, `\`, a drive letter or a URL; not in the project                              |
| Line / range | not a whole number from 1 to the file's last line; `endLine` before `line`, past the end, or without `line` |

One bad citation rejects the whole claim, even next to real ones. Rejected claims keep their reasons (for the report's audit trail); kept claims are labelled `source: 'ai'` (`AiClaimSchema`). Findings already have `source: 'deterministic' | 'ai'`.

---

## Data retention

The PRD wants an LLM provider with zero-data-retention terms and no training on customer code.

- **Groq**: its terms say API inputs and outputs are not used for training. Zero Data Retention is a self-serve switch: **console.groq.com → Settings → Data Controls → turn on Zero Data Retention**. You have to do this in your account; it isn't something the code can set.
- **Claude** (production): ZDR is arranged with Anthropic for the organisation. Some models need 30-day retention (for example Claude Fable 5.2) and are refused under ZDR; the defaults here (Haiku 5.5, Opus 5.5) don't.
- Until ZDR is on, use the AI layer only with public repos (the benchmark repos are all public on GitHub).

---

## Benchmark

`npm run bench:ai` (offline, about a minute): the validator test set on all 65 supported repos. `npm run bench:ai -- --live 5`: also asks the large model for a project overview of 5 repos, twice. The second pass must come from the cache; claims are validated like any AI output.

Live run (2026-11-10, Groq `openai/gpt-oss-120b`, reasoning effort low, one overview call per repo):

| Repo                               | Input tokens | Output tokens | List-price cost | Claims kept | Rejected | 2nd pass |
| ---------------------------------- | ------------ | ------------- | --------------- | ----------- | -------- | -------- |
| hashnode-mern-starter              | 3,242        | 686           | $0.00090        | 8           | 0        | cached   |
| adrianhajdin-project-mern-memories | 1,649        | 1,076         | $0.00089        | 4           | 0        | cached   |
| bradtraversy-proshop-mern          | 4,124        | 552           | $0.00095        | 5           | 0        | cached   |
| mohamedsamara-mern-ecommerce       | 4,047        | 532           | $0.00093        | 4           | 1        | cached   |
| bradtraversy-devconnector-2-0      | 4,349        | 991           | $0.00125        | 6           | 0        | cached   |
| **Total**                          | 17,411       | 3,837         | **$0.00491**    | 27          | 1        | 5/5      |

The one rejected claim was a real catch: the model said the project has "12 Mongoose model files (not listed in the digest)" and cited nothing. The kept claims point at the right files and line ranges (for example the auth routes in `routes/api/auth.js:56-78` and the Redux action creators that call them).

**What the first live run found (fixed before this one):**

- gpt-oss spends part of its output on hidden reasoning; with a 1,500-token cap every answer was cut off, so nothing was cached. Now: reasoning effort `low` (a prompt setting, part of its hash) and room for 3,000 output tokens.
- In JSON mode Groq answers a reply that isn't valid JSON with a 400 instead of the text. Now the text is passed on as `stop: invalid_json`: the validator reports it and it is never cached.
- Groq's 8,000 tokens per minute counts input and output together, so the per-call input limit is 4,500 tokens.

**Limit:** the validator checks that every citation exists, not that it is the most relevant one (a claim can cite a real but unrelated evidence ID). Checking relevance would be a later improvement.

---

## Status

| Item                       | State                                                               |
| -------------------------- | ------------------------------------------------------------------- |
| Unit tests (`packages/ai`) | 22 pass (`"line": null` read as no line)                            |
| Gate benchmark             | 4607/4607 fabricated blocked, 1511/1511 real accepted               |
| Live Groq check            | 5/5 repos, 27 claims kept, 1 rejected, $0.0049, 5/5 cached on rerun |
| Lint, typecheck, format    | clean                                                               |
| ZDR on Groq                | to do (your account setting)                                        |
| AI stages in the pipeline  | next phases (M6, M7, M8)                                            |
