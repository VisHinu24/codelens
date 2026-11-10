# Phase 11: M7 AI quality review

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), section M7.
Builds on Phase 9's AI layer and Phase 10's layer classifier. Tick each box when it's done.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Pick top-risk files (largest, most complex, most imported, auth/payment)
- [x] **P0** Checklist review: separation of concerns, error handling, validation, naming, dead code, consistency
- [x] **P0** Findings are informational only: severity + evidence, **not** fed into score
- [x] **P1** Similarity signals vs. common tutorials/boilerplates (info only, not a verdict)

---

## Checks (no exit gate is set for this phase; these are the ones used)

| Check                                                                    | Result                                                                    |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Auth code picked for review, in repos that have it                       | **47/47 repos**                                                           |
| Altered copies of each tutorial recognised: comments and strings changed | **26/26**                                                                 |
| … half the files only                                                    | **26/26**                                                                 |
| … and the 15 most used names renamed                                     | 22/26 (the 4 misses are small repos; see limits)                          |
| Unrelated tutorials matching each other (≥ 20%)                          | **0** (only ProShop v1 ↔ v2, the same course rewritten, 21–24%)           |
| M7 findings never scored                                                 | `isScored()` is false for every M7 and `code_quality` finding (unit test) |
| Live review, 3 repos × 6 files                                           | 33 findings kept, 0 rejected; $0.0103 at list price                       |

`npm run bench:review` (offline: picks, similarity, copy detection), `-- --only <id>` for one repo, `-- --live 3` adds the AI review. The reference set is rebuilt with `npm run review:references`.

**One real match among the student repos:** `yasasbanukaofficial-allie-image-gen` shares 36% of its code fingerprints with the JavaScript Mastery AI image-generation tutorial (`adrianhajdin/project_ai_mern_image_generation`), mostly in `CreatePost.jsx`, `Home.jsx`, `FormField.jsx` and `postRoutes.js`. It is reported as information for the evaluator, not a verdict.

---

## How it works (`packages/review`, stage `quality_review`)

**1. Risk files** (`risk.ts`). Every source file (no tests, data, seeds, build output, config files or files under 15 lines) gets a score: lines, its most complex function and how many files import it (each relative to the project's largest), plus a bonus for auth and payment code. Auth and payment are judged by what the code uses (`jsonwebtoken`, `bcrypt`, `passport`, `stripe`, `paypal`, `razorpay`, ...); a file name alone counts only on the backend (`CheckoutSteps.jsx` is a progress bar). Picked, 6 by default: the top auth file and the top payment file (backend first), then by score with at least half from the backend. Each pick says why ("large file (306 lines)", "complex function OrderScreen (complexity 15)", "imported by 8 files", "authentication code").

**2. Checklist review** (`checklist.ts`, prompt `quality_review` v2, large model). The model sees one file per call with line numbers. A file too long for one call (Groq: 4,500 input tokens) shows its first 25 lines and its most complex functions, up to 90 lines each, as many as fit; the gaps are marked. What M2 already reported about the file is listed so it isn't repeated. The prompt asks for at most 5 precise findings and says to check for an enclosing try/catch (or `asyncHandler`, `.catch()`, error middleware) before reporting missing error handling, to keep validation findings to server input, and to report "unused" only from a fully shown file.

Each finding is kept only if: the check is one of the six, the severity is known, the title is real, and its lines exist in the file (the Phase 9 validator) **and were shown to the model**. Rejections keep their reason (`unknown_check`, `lines_not_shown`, `line_out_of_range`, `duplicate`, ...).

**3. Similarity** (`similarity.ts`, P1). Code is tokenised (comments dropped, strings → `S`, numbers → `N`, names kept), cut into 30-token runs, hashed and winnowed (window 10), the method plagiarism tools like MOSS use. The reference set is the 26 benchmark repos labelled `tutorial` at their pinned commits (`packages/review/data/references.json`, 570 KB of hashes, no code). Fingerprints found in 4 or more references are boilerplate and never count on either side (109 of them: Express / React setup). Similarity = the share of the project's fingerprints found in a reference; a match is reported from 20% (and at least 20 shared fingerprints), with the files that share the most. The project's own repo is never compared with itself.

**4. Findings.** All M7 findings are `category: code_quality`, which is not a scored category; AI review findings are `source: ai`, similarity findings `deterministic` with severity `info`. Each cites a file evidence item with the cited lines and a code snippet. `isScored(finding)` (in `@codelens/shared`) is the filter the scoring stage must use: false for M7 and for `code_quality`.

| Finding    | Severity        | Source          | Example title                                                                           |
| ---------- | --------------- | --------------- | --------------------------------------------------------------------------------------- |
| Checklist  | from the review | `ai`            | `Error handling: pre('save') hook continues after calling next()`                       |
| Similarity | `info`          | `deterministic` | `Code similar to a known tutorial: adrianhajdin/project_ai_mern_image_generation (36%)` |

**Stage `quality_review` (worker)**: reads the manifest, source, functions, import graph and M2 findings; runs the above with the shared AI session (commit-keyed cache, budget); saves M7 findings to Postgres and `ai/review.json`, `ai/review-evidence.json`, `ai/review-usage.json`. Without an AI provider the review is skipped with the reason and similarity still runs. The AI-stage plumbing shared with M6 (reading sources, static outputs, the AI session) is in `apps/worker/src/ai-session.ts`; M6's usage file is now `ai/understanding-usage.json`.

---

## Live run (2026-11-10, Groq `openai/gpt-oss-120b`, prompt v2, reasoning effort medium)

| Repo                               | Files | Findings | Input tokens | Output tokens | List-price cost |
| ---------------------------------- | ----- | -------- | ------------ | ------------- | --------------- |
| hashnode-mern-starter              | 6     | 12       | 8,740        | 3,228         | $0.00325        |
| adrianhajdin-project-mern-memories | 6     | 12       | 6,547        | 2,917         | $0.00273        |
| bradtraversy-proshop-mern          | 6     | 9        | 11,985       | 4,139         | $0.00428        |
| **Total**                          | 18    | 33       | 27,272       | 10,284        | **$0.01026**    |

Checked by hand against the code. Correct and useful, for example: proshop's `userModel.js` `pre('save')` calls `next()` without `return`, so an unchanged password is hashed again; `OrderScreen` mutates the order from the Redux store; the PayPal script has no load-error handler; memories' `updatePost` / `deletePost` / `likePost` have no try/catch, `createdAt: { default: new Date() }` freezes the date at start-up, and the controller creates an unused router.

**What the first live run (prompt v1) got wrong, fixed in v2:** "missing try/catch" for code already inside a try block, "unused import" for a name that is used, many "validation" findings on frontend action creators; and the picks were all frontend files for proshop (a file name like `CheckoutSteps.jsx` counted as payment code, the backend auth middleware wasn't picked). v2 cut findings from 54 to 33 with far fewer wrong ones; a few weak "validation" findings on frontend code remain.

---

## Known limits

- The validator proves a finding points at real, shown lines, **not that it is right**. Findings are labelled as AI review, informational and unscored for that reason.
- Similarity is token-based: renaming most identifiers in a small project hides it (4 of 26 renamed copies were missed), and a match says code was shared, not who copied whom.
- The reference set is the 26 tutorials in the benchmark; other popular tutorials are not in it yet (`npm run review:references` rebuilds it from `benchmark/repos.json`).
- The free Groq tier makes the review the slowest AI stage: 6 calls per evaluation, about 1–2 minutes.
