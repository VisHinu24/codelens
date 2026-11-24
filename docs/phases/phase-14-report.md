# Phase 14: Frontend (React + Vite + TS + Tailwind + TanStack Query)

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), M9, user stories 1–4 and 6–7.
Builds on every earlier stage's stored results and [Phase 13](phase-13-scoring.md). Tick each box when it's done.

**Status: built; evaluator read-through open.** Everything below is implemented and tested, including real runs under gVisor on GitHub Actions (2026-11-24). The gate still needs 3+ evaluators. The proposed defaults under "Decisions to confirm" were used.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

### Prerequisite

- [x] **P0** Env re-runs keep their static analysis outputs and rubric (see [Fix first](#fix-first))

### 14.1 Submission

- [x] Paste URL / upload zip
- [x] Optional `.env` values
- [x] Optional rubric override
- [x] Live stage progress

### 14.2 Report page

- [x] Verdict banner above the fold
- [x] Scores per category with formula + evidence links
- [x] Run status + fallback tier label; list of synthesised/mocked values
- [x] Architecture summary + diagrams
- [x] Feature map
- [x] API results table with request/response evidence
- [x] Issues by severity (deterministic vs AI labelled)
- [x] Code quality section (unscored)
- [x] Viva questions
- [x] Each section shows Completed / Skipped (reason) / Failed

### 14.3 Cohorts and exports

- [x] **P0** Cohort dashboard: table with status, scores, filters, sorting
- [x] **P0** Export PDF and CSV
- [x] **P0** Shareable read-only link
- [x] **P1** Student-facing feedback view (hides viva answers + evaluator notes)
- [x] **P1** Webhooks / LMS export (Google Classroom, Moodle CSV)

**Exit gate 14:** An evaluator can read a report and know the verdict in < 5 minutes; zero-config first report from a pasted URL.

**Gate status:** zero-config passes; the evaluator read-through is open and needs people.

- **Zero-config (passed, 2026-11-24):** the "Benchmark end to end" workflow (`.github/workflows/bench-e2e.yml`, `npm run bench:e2e`) runs the real API and worker under gVisor on a GitHub-hosted runner and submits each repo with its URL only. Run #2: 2/2 supported repos completed with a report, both ran, both PDFs printed.

  | Repo                              | Layout         | Ran     | Total | Band    | Minutes |
  | --------------------------------- | -------------- | ------- | ----- | ------- | ------- |
  | `hashnode-mern-starter`           | single package | running | 69.6  | average | 6.0     |
  | `prashant03-ops-nexcart-practice` | split folders  | running | 76.3  | good    | 4.7     |

  An earlier, cancelled run with 14 repos also showed an unsupported repo ending with a report, and `harisx404-medicalink-hms` stopping at ingest because the repository is no longer on GitHub. The sample is small on purpose; set the `BENCH_LIMIT` repository variable for a larger one.

- **Verdict in < 5 minutes (open):** download the run's `bench-e2e-<n>` artifact, load it with `npm run bench:restore -- "<folder>" replace` (replaces the local database and stored files; nothing from the projects runs locally), and have each evaluator open an unseen report from the "Benchmark" cohort.

How the gate is measured:

1. **Verdict in < 5 minutes:** 3+ evaluators each open a report they haven't seen and correctly state whether it runs, its band and its main problems, in under 5 minutes.
2. **Zero-config:** on a sample of benchmark repos, pasting only the URL and pressing Evaluate produces a report. No name, `.env`, rubric or other input.

### Release checks

These don't replace the gate. They protect evaluator trust and student data, and must pass before the phase is called done.

- [x] **Evidence:** 100% of stored findings on the benchmark resolve to viewable evidence (`bench:report` on the end-to-end run: 88/88 citations resolve)
- [x] **Exports agree:** PDF and CSV totals, bands and category scores equal the report API (`bench:report` on the end-to-end run: 0 problems)
- [x] **No leaks:** shared and student views contain none of the seeded canary values (see [Security](#security))
- [x] **Partial reports:** a run stopped at each pipeline stage renders with an accurate state per section
- [x] **Cohort size:** a seeded 200-submission cohort loads, filters, sorts and exports without errors

---

## What exists and what's missing

The planned items are frontend work, but most of the data they show has no API yet.

| Area           | Exists                                                                                      | Needed for Phase 14                                                      |
| -------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| Evaluation API | Create (URL or zip, with `.env`), read one, retry, re-run with env                          | List; rubric at submission; report read model                            |
| Stored results | `Finding`, `Feature`, `Endpoint`, `Score`, `VivaQuestion`, `AuditLog`; artefacts in storage | Any API that returns findings, features, endpoints, evidence or diagrams |
| Scoring        | `rescore`, rubric per evaluation, cohort or org                                             | Cohort-wide rubric change                                                |
| Cohorts        | `Cohort` table; `cohortId` accepted on a new evaluation                                     | Every cohort route, so no cohort can be created through the API          |
| Web            | Placeholder home, viva pages, score page; URLs matched by hand                              | Router, Tailwind, TanStack Query, report, dashboard                      |
| Export / share | `artefactKeys.reportJson` and `reportPdf` key names only                                    | Generation, storage, links, webhooks                                     |

Facts from the current code that shape the design:

- **`submitterName` is required by the API,** which conflicts with zero-config. The form fills it in (see 14.1).
- **A rubric can only be set after scoring** (`requireScored`), so a rubric at submission needs a small API change.
- **`Endpoint` rows are written only by the understanding stage.** If it failed or was skipped there are none, so the API section falls back to `api/result.json`.
- **Evidence is spread over five files** (`static/`, `setup/`, `runtime/`, `api/evidence.json`, `ai/review-evidence.json`), while `Finding.evidence` stores only ids. The report needs one resolver.
- **API traces are not safe to share.** Request auth headers are redacted, and evaluator env values are removed, but each trace keeps the request body and up to 1.5 KB of the raw response. That can include the test user's password, its JWT and password hashes the project leaked.
- **Env re-runs lose data.** `createEnvRerun` copies the findings, manifest and setup files, but not `static/*`, `ast-index/*` or `rubricId`, and later stages read those under the new evaluation's id. From reading the code, a re-run's Engineering score sees "No README" and drops the `.env.example` part, Architecture sees no large files, the understanding stage gets an empty import graph and no static evidence, and custom weights are lost. Not yet reproduced with a real re-run.

## Fix first

A small separate PR before 14.1. Add an integration test asserting that a re-run with unchanged inputs keeps the same Engineering and Architecture scores and the same rubric. Then copy the static outputs and `rubricId` in `createEnvRerun`. Otherwise reports and cohort tables would show wrong scores for every re-run.

## 14.1 Submission

**Page:** `/evaluations/new`, with `/` offering the same URL box. Only the URL (or zip) is required. Everything else sits under a collapsed "Options".

| Input             | Behaviour                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Repo URL          | Validated with `RepoUrlSchema` as you type. Optional branch and commit under Options                                              |
| Zip               | Drag or pick, ≤ 200 MB, upload progress                                                                                           |
| Submitter name    | Optional in the form. Defaults to `owner/repo`, or the zip's file name. The API contract stays the same                           |
| `.env` values     | Paste a `.env` or add rows. Parsed in the browser, checked with `EnvValuesSchema`, masked, and never shown again after submission |
| Rubric override   | Six weights with live rescaling, plus optional thresholds. Reuses `UpdateRubricSchema` and `weightsProblem`                       |
| Cohort (optional) | Pick an existing cohort                                                                                                           |

If the server has no `ENV_ENCRYPTION_KEY`, the API answers 503 `env_unavailable`. The form keeps the input, explains the problem and offers to submit without `.env` values.

**Rubric at submission.** Add an optional `rubric` to `CreateUrlEvaluationSchema`, and to the zip fields as a JSON string, like `env`. Extract the "reuse or create a Custom rubric" logic from `scores.ts` into one helper, set `Evaluation.rubricId` at creation, and write a `score.rubric_set_at_submission` audit entry. Invalid weights are refused before anything is queued.

**Live progress:** `/evaluations/:id` polls `GET /evaluations/:id` with TanStack Query every 2 s while queued or running, then stops. It shows all nine stages with state, duration and skip or failure reason, offers retry on failure, and becomes the report when the run ends. Sections appear as their stages finish.

## 14.2 Report page

### Read model (`packages/report`)

`buildReport(db, storage, evaluationId, audience)` returns a Zod-validated `ReportView`. The page, PDF and shared views all use it, so they cannot disagree.

It is **composed on read, not stored**. Scores change on every override or re-weight, so a saved `report.json` would go stale. A missing optional artefact makes that section `skipped` or `failed`, and never fails the whole report.

| Section                   | Shows                                                                                       | Reads                                                        | State from                          |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ----------------------------------- |
| Verdict banner            | See below                                                                                   | `runResult`, `failureReason`, `scoreTotal`, `scoreSummary`   | derived                             |
| Scores                    | Score × weight per category, formula, metrics, deductions, gate, evidence links, overrides  | `Score` rows, `scoreSummary`                                 | `scoring`                           |
| Run status                | Install, backend, frontend, root cause, **fallback tier label**                             | `runtime/run.json`, `runtime/boot.json`, `setup/result.json` | `setup`, `runtime`                  |
| Synthesised / mocked      | Env keys with type, origin and stand-in value; mocked calls by service, host, method, count | `runtime/boot.json`                                          | `runtime`                           |
| Architecture              | Summary, layers, architecture and ER diagrams                                               | `ai/understanding.json`, `architecture.mmd`, `er.mmd`        | `understanding`                     |
| Feature map               | Feature → page, routes, models, status                                                      | `Feature` + `Endpoint`                                       | `understanding`                     |
| API results               | Route, status, latency, tier; opens request/response evidence                               | `Endpoint`, else `api/result.json`; `api-traces.jsonl`       | `api_test`                          |
| Issues                    | Grouped by severity, each with a **Deterministic** or **AI** label and evidence             | `Finding` where `isScored`                                   | stage of the finding's module       |
| Code quality (not scored) | Lint, complexity, duplication, AI review, similarity signals                                | `Finding` where `!isScored`, `ai/review.json`                | `static_analysis`, `quality_review` |
| Viva                      | Questions, expected answers, code, student answers, grades, session state                   | `VivaQuestion`, latest `VivaSession`                         | `viva`                              |

Every section shows **Completed**, **Skipped (reason)** or **Failed (error)** from `stageStatuses`.

**Verdict banner.** Evaluation state and score are separate facts and are never merged into one pass/fail. CodeLens recommends, the evaluator decides. It must fit above the fold at 1366 × 768.

| Condition                              | Headline                       | Shows                                 |
| -------------------------------------- | ------------------------------ | ------------------------------------- |
| Queued or running                      | Evaluating                     | Current stage                         |
| Failed before scoring                  | Evaluation incomplete          | Failed stage, retry; no band          |
| `runResult = running`                  | Runs · _band_                  | Total, band, tier label               |
| `runResult = partially_running`        | Partly runs · _band_           | Total, band, what didn't start        |
| `runResult = failed`                   | Does not run · _band_          | Root cause, what the student must fix |
| Any red flag (combines with the above) | Red flag strip above the score | Each flag, linked to its evidence     |
| Any category overridden                | "Adjusted by evaluator" marker | Computed and final value              |

**Synthesised and mocked values.** Stand-in values are shown to the evaluator because they are what the app really ran with. Evaluator-supplied keys show as "supplied by you" with no value (`EnvEntry.value` is never stored for them). Mock paths are shown without their query string.

### Evidence resolver

`GET /evaluations/:id/evidence/:evidenceId` finds the item across the five files and returns it by kind. It opens in a side panel so the evaluator keeps their place.

- `file`: path, lines, stored snippet (the source is deleted after the run, so nothing is re-read).
- `log`: the cited lines with a few lines of context, capped at 200 lines.
- `api_trace`: that one request and response, with password fields and JWT-shaped strings masked.
- `tool`: tool, rule and location.

Re-runs copy findings from the original, so lookup walks the `rerunOfId` chain. A storage key read from an evidence file is used only if it belongs to this evaluation or an evaluation in that chain. Evidence that can't be resolved shows "evidence unavailable" and fails the release check.

## 14.3 Cohorts and exports

### Cohort dashboard (P0)

**Which evaluation counts.** A submission can have several evaluations. The table uses the **newest scored one**, else the newest. A re-run in progress shows a marker and keeps the old score until the new one finishes.

**Table:** submitter, repo, status, run result, tier, total, band, six category scores, red flags, viva state. Filters for status, run result, band, red flags and search. Sort on any column.

**Fair sorting.** Evaluations with and without a viva have differently rescaled weights. The table shows viva state per row, and a missing category is blank, never 0. Unscored rows sort last.

**Adding submissions.** `POST /cohorts/:id/submissions` takes up to 500 rows (`submitterName`, `repoUrl`, optional `branch`, `commitSha`, `studentRef`) and returns a result per row, so one bad URL doesn't reject the file. An identical name + URL + branch + commit already in the cohort is skipped. Zips go through the existing upload with `cohortId`, one at a time, and the page waits and retries on a rate-limit response.

**Cohort rubric.** Setting it queues a `cohort_rescore` job that calls the existing `rescore` on each counted evaluation, with progress on the page. It writes one `cohort.rubric_changed` audit entry and never re-runs a sandbox. Category overrides are kept. An evaluation with its own weights keeps them, because `resolveRubric` puts them first; the table marks these rows "custom weights" and offers a reset.

### Export PDF and CSV (P0)

**CSV** (`GET /cohorts/:id/export.csv`, using the current filters). One row per submission: name, student reference, repo, commit, run status, total, band, six category scores, red flag count, viva state, adjusted yes/no, evaluation id. UTF-8 with BOM for Excel. Text cells starting with `=`, `+`, `-`, `@`, tab or CR are prefixed with `'`, because names and URLs come from students.

**PDF** (`POST /evaluations/:id/report/pdf`, then poll, then download). A new `reports` queue in the worker:

1. Build `ReportView` and hash it. If a PDF with that hash exists, reuse it.
2. Render it to static HTML with `react-dom/server`.
3. Print it in headless Chromium with **JavaScript off and all network blocked**.
4. Save to `{org}/{evaluation}/reports/{hash}.pdf`.

Mermaid diagrams are rendered to SVG first in a separate blank page (`securityLevel: 'strict'`, no network) and then inlined. If that fails, the PDF says the diagram is unavailable and still completes.

### Shareable read-only link (P0) and student view (P1)

Same pattern as the viva link: 32 random bytes in the URL (`/shared/<token>`), only the SHA-256 hash stored. Default expiry 30 days, revocable, always shows the current score. A link is created for one audience: **reviewer** (P0) or **student** (P1).

Fields are **allowlisted per audience in `buildReport`**, on the server. The client never receives a field and hides it.

| Field                                        | Evaluator | Reviewer link | Student link |
| -------------------------------------------- | --------- | ------------- | ------------ |
| Verdict, total, band, category scores        | ✓         | ✓             | ✓            |
| Run status, tier label, root cause, fixes    | ✓         | ✓             | ✓            |
| Architecture, feature map, endpoint status   | ✓         | ✓             | ✓            |
| Findings: title, severity, source, file:line | ✓         | ✓             | ✓            |
| Red flags                                    | ✓         | ✓             | ✓            |
| Override: that it happened                   | ✓         | ✓             | ✓            |
| Mocked services and counts                   | ✓         | ✓             | ✓            |
| Env keys and stand-in values                 | ✓         | ✗             | ✗            |
| Override notes                               | ✓         | ✓             | ✗            |
| Audit log                                    | ✓         | ✗             | ✗            |
| Similarity signals                           | ✓         | ✓             | ✗            |
| Viva score                                   | ✓         | ✓             | Once graded  |
| Viva questions and student answers           | ✓         | ✗             | ✗            |
| Viva expected answers, viva code             | ✓         | ✗             | ✗            |
| Evidence: logs and API traces                | ✓ masked  | ✗             | ✗            |
| Viva links, edit controls                    | ✓         | ✗             | ✗            |

Viva content stays off all links because a forwarded link before the viva would give away the answers.

**Limit until Phase 15:** there is no login and the API must stay on `127.0.0.1`, so links only open on the local machine. The UI says so. **Do not expose the API to make sharing work.** Phase 15 must make `/shared/*` and `/viva/*` the only routes reachable without a login.

### Webhooks and LMS export (P1)

**Moodle CSV** (`GET /cohorts/:id/export.csv?format=moodle`). Moodle matches grades to students by an identifier, and CodeLens only stores a display name. So this adds an optional `Submission.studentRef` (email, username or ID number), collected in the bulk add. Rows without one are listed before download and left out of the file.

**Google Classroom.** Phase 14 ships a grade CSV (`format=classroom`: student email, grade) for entering grades in Classroom. Pushing grades directly through the Classroom API needs Google sign-in and per-teacher consent, so it waits for Phase 15.

**Webhooks.** Per-org endpoints receive `evaluation.completed`, `evaluation.failed` and `cohort.rescored`.

- **Payload:** ids, status, total, band and red flag count. No code, viva content or evaluator notes.
- **Signed:** HMAC-SHA256 over timestamp + body. The secret is encrypted with `SecretBox` and shown once.
- **Delivery:** from the worker on a `webhooks` queue with retries and a delivery log.
- **SSRF protection:** `https` only, no redirects, and every resolved address must be public (checked at connection time, not only when saved).

## API

| Method       | Path                                    | What                                               | Part |
| ------------ | --------------------------------------- | -------------------------------------------------- | ---- |
| POST         | `/evaluations`                          | **Changed:** accepts optional `rubric`             | 14.1 |
| GET          | `/evaluations`                          | Paged list: status, cohort, search                 | 14.1 |
| GET          | `/evaluations/:id/report`               | `ReportView` (evaluator)                           | 14.2 |
| GET          | `/evaluations/:id/evidence/:evidenceId` | One evidence item                                  | 14.2 |
| GET / POST   | `/cohorts`                              | List / create                                      | 14.3 |
| GET / PATCH  | `/cohorts/:id`                          | Read / rename, deadline                            | 14.3 |
| GET          | `/cohorts/:id/table`                    | Rows with filter, sort, paging, and status counts  | 14.3 |
| POST         | `/cohorts/:id/submissions`              | Bulk add, result per row                           | 14.3 |
| PUT / DELETE | `/cohorts/:id/rubric`                   | Set / clear weights, queues re-score               | 14.3 |
| GET          | `/cohorts/:id/rescore`                  | Progress                                           | 14.3 |
| GET          | `/cohorts/:id/export.csv`               | `format=grades` (default), `moodle` or `classroom` | 14.3 |
| POST / GET   | `/evaluations/:id/report/pdf`           | Queue / read status                                | 14.3 |
| GET          | `/evaluations/:id/report/pdf/download`  | The file                                           | 14.3 |
| GET / POST   | `/evaluations/:id/shares`               | List / create `{ audience, expiresInDays }`        | 14.3 |
| DELETE       | `/evaluations/:id/shares/:shareId`      | Revoke                                             | 14.3 |
| GET          | `/shared/:token`                        | `ReportView` for that link's audience              | 14.3 |
| GET / POST   | `/webhooks`                             | List / create                                      | 14.3 |
| DELETE       | `/webhooks/:id`                         | Remove                                             | 14.3 |
| GET          | `/webhooks/:id/deliveries`              | Recent deliveries                                  | 14.3 |

The write limiter in `apps/api/src/app.ts` must also cover bulk add, PDF and cohort re-score. `/shared` gets its own limit, plus `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex` and `Cache-Control: no-store`. An unknown, expired and revoked token all return the same 404.

## Database

One migration:

- **`Submission.studentRef`:** optional email, username or ID number for LMS export.
- **`ReportShare`:** `id`, `evaluationId`, `tokenHash` (unique), `audience` (`reviewer | student`), `createdById?`, `createdAt`, `expiresAt`, `revokedAt?`, `lastViewedAt?`, `viewCount`.
- **`ReportExport`:** `id`, `evaluationId`, `contentHash`, `status`, `storageKey?`, `error?`, `createdAt`; unique on `(evaluationId, contentHash)`.
- **`CohortRescore`:** `id`, `cohortId`, `status`, `total`, `done`, `failed`, `createdAt`, `finishedAt?`.
- **`WebhookEndpoint`:** `id`, `orgId`, `url`, `secretSealed`, `events`, `enabled`, `createdAt`.
- **`WebhookDelivery`:** `id`, `endpointId`, `event`, `status`, `responseCode?`, `attempts`, `createdAt`.
- **Indexes:** `Evaluation(submissionId, createdAt)`, `Submission(cohortId, createdAt)`.

Share creation and revocation go to `AuditLog`. Anonymous views only update the count and last-viewed time.

## Web (`apps/web`)

**Stack:** React, Vite, TypeScript, Tailwind and TanStack Query as planned, plus React Router for routing. Mermaid loads only when a diagram is shown.

| Route                      | Page                                        | Part |
| -------------------------- | ------------------------------------------- | ---- |
| `/`                        | URL box, recent evaluations, cohorts        | 14.1 |
| `/evaluations/new`         | URL or zip form with options                | 14.1 |
| `/evaluations/:id`         | Live progress, then the report              | 14.2 |
| `/evaluations/:id/score`   | Existing score page, restyled               | 14.2 |
| `/evaluations/:id/viva`    | Existing evaluator viva, restyled           | 14.2 |
| `/viva/:token`             | Existing student viva, restyled             | 14.2 |
| `/cohorts`, `/cohorts/:id` | Cohort list and dashboard                   | 14.3 |
| `/shared/:token`           | Read-only report (reviewer or student view) | 14.3 |

**Quality bar:** verdict first, then a section nav, with long tables collapsed. Dark mode, no sideways page scroll at 375 px, keyboard-reachable tables and panel, status never shown by colour alone.

## Security

All project output is hostile: file names, commit data, feature names, logs, response bodies and AI text derived from them.

- No `dangerouslySetInnerHTML`, except Mermaid SVG, which is sanitised with DOMPurify first. Mermaid runs with `securityLevel: 'strict'`.
- Links from project data are shown as text unless they are `http(s)`, and open with `rel="noopener noreferrer"`.
- `.env` values entered in the form are never put in URLs, query caches, logs or browser storage.
- Allowlist per audience on the server; a test asserts the exact key set of each view.
- **Canary test:** seed an evaluation with marker strings in expected answers, viva answers, override notes, trace bodies, logs and env values. Assert none appear in the reviewer or student JSON, HTML or PDF text.
- Every new route checks `orgId`, including cohort ids in bodies and evaluation ids under a share.

## Build order

Each step is one reviewable PR.

1. **Fix first:** env re-run outputs and rubric.
2. **Web foundation:** Tailwind, TanStack Query, router, existing pages moved over.
3. **14.1 Submission:** form, rubric at submission, live progress.
4. **Report read model:** `packages/report`, report and evidence APIs, masking, audience allowlist.
5. **14.2 Report page:** all sections and partial states.
6. **14.3 Cohort dashboard:** API, bulk add, table, cohort rubric and re-score.
7. **14.3 Exports:** CSV and PDF.
8. **14.3 Sharing:** reviewer links, student view, canary test.
9. **14.3 LMS and webhooks (P1).**
10. **Gate:** `npm run bench:report`, zero-config run, evaluator read-through.

## Checks to add

- **Unit:** verdict table, section states, allowlists, masking, CSV escaping, `.env` parsing, default submitter name, counted-evaluation rule, webhook signing and address checks.
- **Integration:** rubric at submission, report on complete and partial runs, evidence resolution, cohort flow, re-score keeps overrides, share expiry and revocation, cross-org access refused.
- **Benchmark (`bench:report`):** for each stored evaluation, build all three views, resolve all evidence, render the PDF and compare its numbers to the API.
- **Browser:** submission, report, dashboard and shared view in light and dark, at 1366 px and 375 px.

## Decisions to confirm

| Decision               | Proposed default                                | Why it matters                                                    |
| ---------------------- | ----------------------------------------------- | ----------------------------------------------------------------- |
| PDF engine             | Headless Chromium through Playwright            | Adds a large dependency to the worker image                       |
| Viva on reviewer links | Hidden                                          | A second grader may want them; they get it with login in Phase 15 |
| Default link expiry    | 30 days                                         | Student data under the DPDP Act                                   |
| Student view timing    | Available whenever the evaluator creates a link | Could be held until grades are released                           |
| Google Classroom       | CSV now, direct API push after Phase 15         | Direct push needs Google sign-in and consent                      |

## Not in this phase

- Login, roles and per-user audit actors (Phase 15).
- Direct Google Classroom API push (after Phase 15).
- Side-by-side comparison of submissions (PRD goal 6, not in the Phase 14 plan; a later phase).
- Ask-the-codebase chat, voice viva, change-request challenge.
- Fixing install and frontend-build flakiness from Phase 13. It is worth doing before real cohort runs, but it belongs to the setup and runtime stages.
- The timed 10-evaluator study and ±10% expert agreement (GA metrics).
