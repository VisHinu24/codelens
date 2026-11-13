# Phase 13: M9 scoring engine

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), "Scoring rubric" and M9.
Builds on every earlier stage's stored results. Tick each box when it's done.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Default rubric: Runnability 25, Functionality 30, Architecture 15, Security 10, Eng. practices 10, Viva 10
- [x] **P0** Viva excluded + weights rescaled when no viva run
- [x] **P0** Hard gate: not running → Functionality capped at 30% of its weight
- [x] **P0** Critical security red flag (committed secrets, auth bypass) regardless of score
- [x] **P0** Each category shows raw metrics, formula, linked evidence
- [x] **P0** Bands: 85–100 Excellent · 70–84 Good · 50–69 Average · <50 Needs work
- [x] **P0** Evaluator-editable weights; re-score without re-run
- [x] **P0** Category override with mandatory note; audited
- [x] Code quality section shown but carries **no weight**
- [x] Deterministic evidence ≥ 60% of total score

**Exit gate 13:** Same commit run twice scores within ±2 points.

---

## Exit gate

Run on 2026-11-13 with `npm run bench:scoring -- --limit 13 --concurrency 1` (gVisor, one sandbox at a time like the worker's default; each repo installed, run and API-tested twice from scratch, no `.env`, no viva), after Functionality was changed to judge routes on their valid request (below).

**12 of 13 repos scored the same both times (Δ 0); scoring adds no variance of its own.** The one miss came from the runtime:

| Repo                  | Run 1 | Run 2 | Δ   | Why                                                                                          |
| --------------------- | ----- | ----- | --- | -------------------------------------------------------------------------------------------- |
| hashnode-mern-starter | 65.0  | 72.0  | 7   | run 1: "The build finished but produced no index.html", so the frontend didn't serve its app |

Hashnode's frontend failed this way 3 times in 10 runs over two days (once with two sandboxes in parallel); the benchmark now prints the run's causes, which is how it was caught. Two repos (devconnector, hayroo's client) failed to install on both runs of this sweep after installing fine earlier the same day; installing devconnector again by hand worked, so that was the registry or the network, not the repo. Both are runtime / setup issues (Phases 6–7); an evaluator sees them on the score page (Runnability's gate) and can re-run the evaluation.

Earlier sweep with the first Functionality formula (same day): 10/12, the two misses also runtime (hashnode's frontend, devconnector's run failing once); both gave Δ 0 rerun alone.

Deterministic share of the total: 1.0 on every repo (no viva; 0.9 with a viva and the default rubric), gate ≥ 0.6. Results: `benchmark/results/scoring-2026-11-13T18-00-54-581Z.json` (sweep), `…T18-04-51-662Z.json` (SlotWizard), `…T14-30-37-887Z.json` (first formula).

## Checks

- `npm test`: 251 unit tests (19 in `packages/scoring`): every category's formula on a clean project, the not-running gate (Runnability 0, Functionality capped at 30), partial runnability (mocked services, harness only, AI fix), functionality judged on the valid request (security issues and bad-input errors don't fail a route, refused requests count half, untested routes and features left out, bad-input deduction, features re-derived from their routes), "not measured" when too few routes ran, architecture deductions (inline handlers, unmounted router, god files), engineering rescaled without git history, security family caps and the M7 review ignored, same result whatever the finding order, viva excluded until fully graded, weights rescaled, overrides, re-weighting, the 40% cap on AI-graded weight, band boundaries, red flags (rule ids and the title fallback for older findings).
- `npm run test:integration`: 31 integration tests; `tests/integration/scoring.int.test.ts` runs the real scoring stage on stored stage outputs, reads the breakdown through the API, checks two evaluations of the same inputs score the same, changes weights (invalid and over-40%-AI weights refused, identical weights reuse the rubric row), overrides with and without a note, removes the override, resets the weights, reads the audit trail, and adds a graded viva.
- Lint and typecheck clean. The score page was checked in the browser (override, weights, phone width at 375 px).

## How it works (`packages/scoring`, stage `scoring`)

Every category gets a **raw score 0–100** from what earlier stages stored, as a sum of parts (points out of a maximum) minus deductions. Parts that don't apply to the project are left out and the rest rescaled (a backend-only project isn't marked down for having no React pages; a zip upload has no git history). Nothing reads the clock, the network or a model, so the same inputs give the same numbers.

| Category      | Parts (max points)                                                                                                                                                                                                  | Deductions                                                                                                                                                                  | Reads                                      |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Runnability   | install (30: share of packages installed, −5 each that needed relaxed peer deps or another Node), backend start (45: plain 45, services mocked 40, harness only 15, started but died 10), frontend serves HTML (25) | −20 per AI setup fix, −10 per automatic fix; **0 if nothing ran**                                                                                                           | `setup/result.json`, `runtime/run.json`    |
| Functionality | API routes (70 × (work + ½ refused) / tested, judged on the valid request), features (30 × worked / tested); untested routes and features left out                                                                  | −3 per route that answers a bad request with a server error, −5 if it crashes the server, at most −15                                                                       | `api/result.json` (per route), feature map |
| Architecture  | handlers outside route files (25), models in a model layer (15), server setup split (10), pages / components (15), central API client (10), frontend calls matched (15), no god files (10, −3 per very large file)  | −10 if a router is never mounted                                                                                                                                            | manifest, M6 layers, static report         |
| Security      | starts at 100                                                                                                                                                                                                       | per scored security finding: critical 40, high 20, medium 8, low 2, capped per rule family (vulnerable dependencies 30, secrets 60, unprotected write routes 30, others 40) | findings (M2, M3, M5)                      |
| Engineering   | git history (25: commits up to 20, no single/bulk commit, not last-minute), tests (20), README (25), `.env.example` (15), start scripts (10), lockfile (5)                                                          | −5 if `node_modules` is committed                                                                                                                                           | manifest, static report                    |
| Understanding | mean viva grade × 100 (AI grade or the evaluator's)                                                                                                                                                                 | —                                                                                                                                                                           | viva session and grades                    |

**Hard gate.** When nothing ran (`runtime/run.json` status Failed, or the runtime stage never ran), Runnability is 0 and Functionality gets static credit only: 30 × the average of routes mounted, frontend calls that match a route, and models defined. A harness-only backend counts as running (its routes really were called).

**Functionality is judged on the valid request.** The API stage sends each route one valid request and up to three bad ones (no token, missing field, wrong type, bad id). A route **works** if the valid request succeeds, is **broken** on a 5xx, a crash or no answer, and counts as half if it refused CodeLens's generated request (a 400 on a body CodeLens made up, e.g. a timetable it can't invent). Routes CodeLens couldn't call (needed a login it couldn't get, not found at the extracted path, no record to address) are **left out**, not counted against the student. Security problems found with the bad requests (login bypass, password in the response, no auth) are scored under Security only, so they aren't counted twice; a 500 on a bad request is a small robustness deduction. A feature's status is worked out again from its routes' verdicts. If fewer than a quarter of the routes could be tested, Functionality is **not measured**: static credit only, at most 60, with the reason shown. The first formula (any failing case failed the route, unexecuted routes counted as half a failure) put 10 of 12 tutorial projects in Average, mostly for CodeLens's own limits; this one moved the projects that run to Good (see the benchmark).

**Red flags** (`redFlags`), shown above the score whatever it is: a committed `.env` or a critical secret in the source (`committed-env-file`, `secret-*` at critical), and auth bypass found by the API tests (`api-login-bypass`, `api-accepts-wrong-password`, `api-unprotected`). Findings now keep their `ruleId` (new column) so scoring groups and flags by rule; findings stored before Phase 13 are matched by title.

**Total.** `combine` takes the stored raw scores, the evaluator's overrides and the rubric: a category counts when its weight is above 0 and it applies (or is overridden); the counted weights are rescaled to 100; total = Σ raw × weight / 100, one decimal; then the band (thresholds from the rubric, default 85 / 70 / 50). With no viva, the default weights become 27.8 / 33.3 / 16.7 / 11.1 / 11.1.

**Deterministic share ≥ 60%.** Only Understanding comes from a model. A rubric whose AI-graded weight is over 40% of the total is refused, and every score reports the share decided by deterministic evidence (1.0 without a viva, 0.9 with the default rubric). An overridden category counts as the evaluator's, not the AI's.

**Code quality** (lint, complexity, duplication, the M7 AI review) is never an input: `isScored` filters it out, and the score API reports its finding counts separately with `scored: false`.

**Stage `scoring` (worker, last stage).** Reads the stored artefacts, the feature map and findings, and M6's layers (`ai/understanding.json`, or worked out again without AI if that stage was skipped), computes the five run-based categories and saves them (`Score` rows with `details`: metrics, parts, deductions, formula, gate, evidence links) and `stages/scoring.json`. Then `rescore` adds Understanding and writes weights, total, band and red flags.

**Re-scoring without re-running.** `rescore` only recombines stored raw scores; it runs when the weights change, a category is overridden or the override removed, a viva is graded (worker), a viva grade is overridden, or a viva session is replaced (API). Rubric used: the evaluation's own, else its cohort's, else the org default, else CodeLens's default.

**Overrides.** The evaluator sets a category's score (0–100) with a note of at least 5 characters; the computed score stays visible next to it, and every set, removal and weight change goes to the new `AuditLog` table (before, after, note, time; `actorId` once there are logins, Phase 15).

## API

| Method | Path                                          | What                                                                                                                                                                                                                         |
| ------ | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/evaluations/:id/score`                      | Total, band, red flags, deterministic share, excluded categories and why, rubric in use (and the defaults), every category (raw, override, weight, weighted, source, details), code-quality counts (not scored), audit trail |
| PUT    | `/evaluations/:id/score/rubric`               | `{ weights, thresholds? }`: re-score this evaluation with these weights (reuses an identical `Custom` rubric row or adds the next version)                                                                                   |
| DELETE | `/evaluations/:id/score/rubric`               | Back to the inherited rubric                                                                                                                                                                                                 |
| PUT    | `/evaluations/:id/score/categories/:category` | `{ raw: 0–100 \| null, note }`: set or remove an override; note required                                                                                                                                                     |

`GET /evaluations/:id` now carries `score: { total, band, redFlags }` once scored. Score edits are not rate-limited with the sandbox-queuing writes.

**Database** (migration `20261113090000_scoring`): `Finding.ruleId`; `Score` gains `applicable`, `included`, `source`, `details`, `computedAt`, `overrideRaw` (with the existing override fields); `Evaluation` gains `rubricId` (→ `Rubric`), `scoreTotal`, `scoreBand`, `scoreSummary`, `scoredAt`; new `AuditLog`.

**Web** (`apps/web/src/score`, `/evaluations/<id>/score`): total and band, red flags, a card per category (score × weight = points, gate, override, and on demand the formula table, metrics and evidence), the weights form, code quality (not scored), and the change log. Plain until the report UI (Phase 14); dark mode; no sideways scroll at 375 px.

## Benchmark

`npm run bench:scoring [-- --limit N | --only <id> | --concurrency 2]` installs, runs and API-tests each repo twice from scratch (fresh volume, no `.env`), scores both with the default rubric and reports the difference; first-run detail per repo goes to `benchmark/workdir/scoring/<id>.json`, and `benchmark/scoring-demo.ts <id>` loads one into a local evaluation for the score page. No npm audit in the bench (it needs the registry and its data changes daily; the stage runs it).

| Repo                                          | First formula | Now  | Band       | Run     | Note                                                  |
| --------------------------------------------- | ------------- | ---- | ---------- | ------- | ----------------------------------------------------- |
| burakorkmez-mern-chat-app                     | 66.8          | 86.5 | Excellent  | running |                                                       |
| vishinu24-slotwizard (updated)                | —             | 86.0 | Excellent  | running | 10 routes work, 2 refused; −9 for errors on bad input |
| burakorkmez-mern-advanced-auth                | —             | 82.9 | Good       | running |                                                       |
| bradtraversy-proshop-mern                     | 68.5          | 82.3 | Good       | running |                                                       |
| adrianhajdin-project-mern-memories            | 68.1          | 80.4 | Good       | running |                                                       |
| meabhisingh-mernprojectecommerce              | 67.8          | 79.3 | Good       | running |                                                       |
| ed-roh-mern-social-media                      | 57.3          | 76.2 | Good       | running |                                                       |
| panshak-accountill                            | 64.7          | 72.7 | Good       | running |                                                       |
| hashnode-mern-starter                         | 70.7          | 72.0 | Good       | running | (65.0 when its frontend build flakes)                 |
| mohamedsamara-mern-ecommerce                  | 52.1          | 70.4 | Good       | running | not measured: 1 of 73 routes tested                   |
| srivignesh-slotwizard (original)              | 67.1          | —    |            | running | first formula only                                    |
| adrianhajdin-project-ai-mern-image-generation | 66.8          | 66.6 | Average    | running |                                                       |
| bradtraversy-devconnector-2-0                 | 64.3          | 36.5 | Needs work | failed  | install failed this sweep (network)                   |
| shamahoque-mern-social                        | 37.1          | 37.1 | Needs work | failed  | never runs                                            |
| hasan-py-hayroo                               | 57.2          | 31.9 | Needs work | failed  | install failed this sweep (network)                   |

Scores from the first run of each repo (default rubric, no viva). With two sandboxes in parallel (`--concurrency 2`) hashnode's frontend was more likely to fail, so the gate runs one at a time like the worker. The two SlotWizard rows are a student project the user supplied: the updated version (branch `feat/neo-brutalist-theme`) loses points only for a NoSQL login bypass (Security 58), a missing `.env.example` and 500s on malformed input.

## Known limits

- The weights are per evaluation (or inherited from a cohort / org default rubric); there is no cohort API yet to set a course's rubric and re-score all its evaluations at once (cohort dashboard, Phase 14).
- README accuracy ("−10 if README steps fail") isn't measured: CodeLens doesn't follow the README's steps, so README quality only counts under Engineering.
- Runtime and install differences between runs move the score: hashnode's frontend build sometimes produces no `index.html` (−7), and a failed install (registry or network) zeroes Runnability. Scoring adds no variance of its own; retrying a failed frontend build or install is a follow-up for the setup / runtime stages (Phases 6–7).
- A route that refuses CodeLens's generated request counts as half: CodeLens can't always build a valid body (e.g. a domain object like a timetable).
- `actorId` / `overriddenById` stay empty until sign-in exists (Phase 15).
