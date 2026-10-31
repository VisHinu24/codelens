# CodeLens — PRD (v1: MERN)

Oct 27, 2026 · @Codelens

## Overview

CodeLens takes a Git repository or zip and returns an evidence-backed evaluation report: does it run, how is it built, do its APIs work, and does the author understand it. V1 supports MERN projects (MongoDB, Express, React, Node.js) only.

**Problem.** Evaluating a software project today is slow, subjective and inconsistent. Evaluators lose hours to setup, dependency failures, missing environment variables, unfamiliar code and manual testing. Many projects never run at all. Even when they do, there is no structured way to understand the architecture or check whether the developer understands their own implementation.

**Gap in existing tools.** Each covers one slice; none covers the evaluation workflow end to end.

| Tool | What it covers | What it misses for evaluation |
| --- | --- | --- |
| SonarQube | Static code quality, smells, coverage import | Running the app, architecture, behaviour, intent |
| ESLint | Style and lint rules | Everything beyond syntax and conventions |
| GitHub Copilot | Helps the author write code | Judging someone else's finished code |
| Playwright | Scripted browser tests | Needs tests written by a human first |
| CI/CD pipelines | Builds and runs existing tests | Projects with no CI, no tests, broken setup |

**Approach.** CodeLens combines three layers: deterministic analysis (parsers, linters, dependency and security scanners), runtime verification (sandboxed setup, API probing) and AI reasoning (architecture summary, feature mapping, quality judgment, viva questions). Deterministic evidence comes first; the AI explains and judges on top of it, and every AI claim links back to a file, log line or API trace.

**Vision.** The default way any project is evaluated: colleges, hackathons, hiring teams and open-source maintainers get a consistent, explainable report for every submission.

## Goals, non-goals and success metrics

V1 succeeds if 70% of real MERN submissions get running automatically and evaluators trust the report enough to cut their review time by at least half.

**Goals**

1. Auto-setup and run a MERN project from a repo URL or zip with no manual steps for the majority of projects.
2. Explain the project: architecture, modules, data models, API surface and feature map, all grounded in code.
3. Verify behaviour: hit every discovered API endpoint and check every response.
4. Score runnability, functionality, design, security and engineering practices against a transparent rubric, and report code quality without scoring it.
5. Assess author understanding through generated, code-specific viva questions.
6. Produce one shareable report with evidence for every finding, plus side-by-side comparison for cohorts.

**Non-goals for V1**

- Stacks other than MERN (Django, Spring, Next.js server components, mobile, monorepos with more than one backend).
- Plagiarism or AI-generated-code detection as a verdict (V1 may show similarity signals only).
- Fixing the project for the author or opening pull requests.
- Replacing the human grader: CodeLens recommends, a human decides.
- Load or performance testing beyond basic response times.

**Success metrics**

| Metric | Target for V1 GA | How measured |
| --- | --- | --- |
| Auto-run success rate | ≥ 70% of MERN repos in the benchmark set | App boots and health check passes with no human input |
| Run rate with assisted fixes | ≥ 85% | Includes AI-suggested env vars or one-click fixes |
| Time to report | ≤ 15 min median, ≤ 30 min p95 | Pipeline timestamps |
| Evaluator time saved | ≥ 50% versus manual baseline | Timed study with 10+ evaluators |
| Score agreement with expert graders | Within ±10% on 80% of projects | Blind comparison on the benchmark set |
| Evidence coverage | 100% of findings link to file, log or API trace | Report validator |
| Cost per evaluation | ≤ ₹40 (about $0.50) in LLM + compute | Billing per run |
| Evaluator satisfaction | ≥ 4.2 / 5 | Post-report survey |

## Target users and use cases

The primary V1 user is a college faculty evaluator grading 30–200 MERN projects a semester; hackathon judges are the second wedge because their time pressure is highest.

| Persona | Context | Core need | What they do in CodeLens |
| --- | --- | --- | --- |
| Faculty evaluator (primary) | Final-year and mini projects, batches of 30–200 | Consistent grading, proof the student built and understands it | Add submissions to a cohort, review reports, run viva with generated questions, export grades |
| Hackathon judge | 50–500 submissions in 24–48 hours | Fast triage: what runs, what is real, what is demo-ware | Leaderboard by run status and score, open top reports |
| Technical recruiter / hiring manager | Take-home assignments | Signal on code quality and real understanding | Submit one repo, read summary, use interview questions |
| Student / developer (secondary) | Before submitting | Know if it runs and what will be judged | Self-evaluate, fix setup issues, improve README |
| Open-source maintainer (later) | Onboarding to an unfamiliar repo | Quick architecture understanding | Architecture and feature map only |

**Key user stories**

1. As an evaluator, I paste a GitHub URL and get a report that tells me in one screen whether the project runs, what it does and how good it is.
2. As an evaluator, I add each student's repo URL or zip to a cohort and get a ranked cohort table I can export.
3. As an evaluator, when a project fails to run, I see exactly why (missing env var, bad script, crashed on start) and what the student needs to fix.
4. As an evaluator, I see each API endpoint, whether it worked and the request/response evidence.
5. As an evaluator, I get 10 viva questions specific to this codebase, with expected answers, so I can test whether the student wrote it.
6. As an evaluator, I can adjust rubric weights for my course and re-score without re-running.
7. As a student, I run a self-check before submission and get a list of setup and quality problems to fix.

## V1 scope: MERN support

V1 handles JavaScript or TypeScript MERN projects in the four layouts that cover nearly all student and hackathon repos; anything else is detected and reported as unsupported rather than failing silently.

**Inputs**

- Public GitHub / GitLab URL (branch or commit optional)
- Zip upload (≤ 200 MB)
- Optional evaluator-supplied `.env` values and rubric override; a `.env` is never required (see M3a)

**Supported project layouts**

| Layout | Detection signal | Run strategy |
| --- | --- | --- |
| Split folders (`client/` + `server/` or `frontend/` + `backend/`) | Two `package.json`, one with `react`, one with `express` | Two processes, frontend proxied to backend |
| Root server + nested client | Root `package.json` with `express`, `client/package.json` with `react` | Same as above |
| npm / yarn / pnpm workspaces | `workspaces` field or `pnpm-workspace.yaml` | Install at root, start each app |
| Single package, Express serves built React | One `package.json`, build step + `express.static` | Build, then one process |

**Supported toolchain (V1)**

- Node.js 16, 18, 20, 22 (auto-picked from `engines`, `.nvmrc` or lockfile age)
- npm, yarn (classic and berry), pnpm
- React via Create React App, Vite, or custom Webpack; JS and TS
- Express 4 and 5; Mongoose or the native MongoDB driver
- MongoDB 5–7 started inside the sandbox
- Common extras stubbed or emulated: JWT auth, bcrypt, Multer uploads, Cloudinary / Stripe / SMTP keys (mocked), Socket.io (detected, basic check)

**Out of scope for V1:** Next.js, NestJS, GraphQL-first APIs, Docker Compose–only projects with non-Mongo services, React Native, server-side rendering frameworks, and projects that need paid third-party APIs to function.

## Functional requirements

Nine modules run as one pipeline; priorities are P0 (must ship in V1), P1 (should ship) and P2 (stretch).

### M1. Ingestion and project detection

- P0: Clone by URL / commit, or extract zip; reject repos > 200 MB or > 20,000 files.
- P0: Detect layout, package manager, Node version, frontend tool (CRA / Vite / Webpack), backend entry file and Mongo usage.
- P0: Output a `ProjectManifest` (JSON) consumed by every later stage.
- P1: Git history signals: commit count, authors, time spread, last-minute bulk commits.
- P0: Flag unsupported stacks early with a clear reason.

### M2. Static analysis (deterministic)

- P0: Parse all JS/TS with Babel / TypeScript compiler into ASTs; build a file-level import graph.
- P0: Extract Express routes (method, path, middleware chain, handler file and line), including routers mounted with `app.use(prefix, router)`.
- P0: Extract Mongoose schemas: models, fields, types, validators, refs.
- P0: Extract React routes (React Router), pages, components, API calls (fetch / axios) and map each call to a backend route.
- P0: ESLint with a fixed CodeLens ruleset; complexity, duplication (jscpd), file and function size metrics.
- P0: Security: `npm audit`, secret scanning (gitleaks), hard-coded credentials, missing auth middleware on write routes, NoSQL-injection-prone patterns, CORS `*`.
- P1: Test detection: test framework, number of tests, run them if present and record pass/fail.
- P1: README quality: setup steps present, env vars documented, matches what was actually needed.

### M3. Install and setup

- P0: Install with the detected package manager; on failure retry with an escalation ladder: lockfile install → plain install → `--legacy-peer-deps` → alternative Node version.
- P1: AI setup agent: reads failure logs and proposes a bounded fix (missing script, wrong start command, missing dependency). Every fix is logged and counted against the setup score.

### M3a. Environment variables: testing without a `.env` file

CodeLens tests endpoints with no `.env` at all by discovering every variable the code reads, synthesising safe values, and stepping down a fallback ladder until the routes can be called.

**How values are synthesised**

- Discover keys statically (`process.env.X`, destructuring, `config` files, `dotenv` calls, `.env.example`, README) and infer each one's type from its name and usage: `MONGO_URI` → sandbox Mongo URL, `*_SECRET` → random 64-char string, `PORT` → free port, `*_URL` → local URL, booleans and numbers from comparisons in code.
- P0: Load a preload shim with `node --require codelens-shim.js` that wraps `process.env` in a Proxy: any key the code reads at runtime that is still missing gets a typed default and is logged, so keys hidden in dynamic code are caught too.
- P0: The shim redirects `mongoose.connect` and `MongoClient` to the sandbox database whatever URI the code passes.
- P0: The shim intercepts outbound HTTP (via `nock` / undici mock agent) so Stripe, Cloudinary, SMTP, OpenAI and similar calls get canned success responses instead of failing on fake keys; each mocked call is recorded.
- P1: The shim converts `process.exit()` during startup into a logged error, so one strict config check does not kill the whole run.

**Fallback ladder**

| Tier | What CodeLens does | What it proves | Report label |
| --- | --- | --- | --- |
| 1. Full boot | Starts the app normally with synthesised env and the shim | Endpoints work end to end | Verified |
| 2. Guarded boot | Same, plus mocked third-party services and startup exits caught | Endpoints work; external services not real | Verified (mocked services) |
| 3. Harness mode | Captures the Express `app` (hooking `app.listen` or importing routers directly) and calls routes in-process with Supertest against an in-memory Mongo | Route handlers and models work even if the server's startup code is broken | Verified in harness |
| 4. Static only | Lists the endpoint from the AST with its handler, inputs and auth, but does not call it | Endpoint exists and is wired | Not executed (reason given) |

**Rules**

- Every synthesised or mocked value is listed in the report, so the evaluator knows what was real.
- Functionality is not penalised for mocked third-party services; a missing `.env.example` or undocumented variables are penalised under Engineering practices.
- If the evaluator later supplies real values, only stages 4–5 re-run.

### M4. Runtime verification

- P0: Start MongoDB, backend and frontend inside one sandbox; detect ports from logs and code.
- P0: Health check: backend responds, frontend serves HTML, no crash in first 60 s.
- P0: Capture stdout/stderr, startup time, crash stack traces.
- P1: Seed data: if the project has a seed script, run it; else generate minimal documents from Mongoose schemas.
- P0: Classify the run result: Running, Partially running (one tier up), Failed (with root cause category).

### M5. API testing

- P0: For every extracted route, generate requests: a valid payload from the schema / handler body usage, plus 2–3 negative cases (missing field, wrong type, no auth).
- P0: Auth flow discovery: find register / login routes, create a test user, reuse the token for protected routes.
- P0: Record status, latency, response shape, and server errors per endpoint.
- P0: Flag issues: 500s, unhandled rejections, protected routes reachable without a token, passwords returned in responses, no input validation.
- P1: Endpoints called by the frontend but missing in the backend (and vice versa).

### M6. AI project understanding

- P0: Architecture summary: tiers, folders, key modules, data flow, generated from the manifest + import graph, not raw code dumps.
- P0: Feature map: list of user-facing features, each linked to its React page, API route(s) and model(s), with runtime status (worked / failed / not tested).
- P0: Generated diagrams: architecture (Mermaid), ER diagram from schemas, API table.
- P1: Ask-the-codebase chat for evaluators, grounded in retrieved code chunks with file citations.

### M7. AI quality review

- P0: Review top-risk files (largest, most complex, most-imported, auth / payment code) against a checklist: separation of concerns, error handling, validation, naming, dead code, consistency.
- P1: Similarity signals: near-duplicates of common tutorials or boilerplate repos (shown as information, not a verdict).
- P0: Quality findings are informational: shown in the report with severity and evidence, never fed into the score.

### M8. Understanding check (viva)

- P0: Generate 10–15 questions specific to this codebase across levels: what ("What does the `protect` middleware in `authMiddleware.js` check?"), why (design choices), what-if ("What breaks if two users register the same email at once?").
- P0: Each question has an expected answer, the code it targets and a difficulty.
- P1: Live viva mode: student answers in a timed web form or voice; AI grades against expected answers and the code, evaluator can override.
- P2: Change-request challenge: student gets a small feature request and 30 minutes; CodeLens diffs and evaluates the change.

### M9. Scoring, reports and dashboard

- P0: Weighted score per category (see Scoring rubric) with evidence links; evaluator-editable weights and re-score without re-run.
- P0: Report page: verdict banner, scores, run status, architecture, feature map, API results, issues by severity, viva questions.
- P0: Export PDF and CSV; shareable read-only link.
- P0: Cohort dashboard: table of all submissions with status, scores, filters, sorting.
- P1: Student-facing feedback view (hides viva answers and evaluator notes).
- P1: Webhooks / LMS export (Google Classroom, Moodle CSV).

## Non-functional requirements

Security is the top non-functional requirement: CodeLens runs untrusted code from strangers, so every run is isolated, time-boxed and network-restricted.

**Security and sandboxing**

- Each evaluation runs in a fresh, disposable sandbox (Docker with gVisor runtime, or Firecracker microVMs at scale); never on the API host.
- No privileged containers, read-only base image, non-root user, dropped Linux capabilities, seccomp profile.
- Limits per run: 2 vCPU, 4 GB RAM, 10 GB disk, 30-minute wall clock, process count cap.
- Network: egress only to package registries (npm proxy / cache) during install; no egress during run except the sandbox's own services.
- Secrets supplied by evaluators are encrypted at rest (KMS), injected only at run time, never shown in logs or sent to the LLM.
- `postinstall` scripts allowed only inside the sandbox; flagged in the report if they touch the network or files outside the project.

**Performance and scale**

- Static report available in ≤ 3 minutes even if runtime fails.
- 50 concurrent evaluations at launch; horizontal scale by adding worker nodes.
- A cohort of 200 submissions finishes evaluating within 2 hours of the last one being added.

**Reliability**

- Every pipeline stage is idempotent and resumable; a crash in API testing never loses static results.
- Partial reports are first-class: each section shows Completed, Skipped (with reason) or Failed.
- Deterministic stages produce identical output on re-run; AI stages use fixed prompts, temperature 0 and cached results per commit hash.

**AI quality and cost**

- Every AI claim cites evidence; a validator rejects claims whose file / line does not exist.
- Token budget per run (target ≤ 400k input tokens) enforced by summarising files with AST metadata before sending code.
- Model routing: a smaller model for summaries and request generation, a stronger model for architecture, review and viva.

**Privacy and compliance**

- Source code retained for 30 days by default (configurable to 0); reports retained until deleted.
- LLM provider used with zero-data-retention terms; no training on customer code.
- Role-based access: org admin, evaluator, student. Audit log of who viewed and changed scores.
- Compliant with India's DPDP Act 2023 for student data.

**Usability**

- First report from a pasted URL with zero configuration.
- Report readable on a laptop in under 5 minutes; verdict above the fold.

## System architecture and tech stack

CodeLens is a queue-driven pipeline: the API accepts a submission, a worker runs five deterministic and runtime stages inside a disposable sandbox, then the AI layer reasons over the collected evidence and the scoring engine builds the report.

&#91;embedded content: CodeLens evaluation pipeline · 5 sandbox stages, 3 AI stages\]

**Tech stack for building CodeLens**

| Layer | Choice | Why |
| --- | --- | --- |
| Frontend | React + Vite, TypeScript, Tailwind, TanStack Query | Team already knows MERN; fast report UI |
| API | Node.js + Express (TypeScript), Zod validation | Same language as the analysers; shared types |
| Queue | BullMQ on Redis | Retries, stage-level jobs, concurrency control |
| Platform database | PostgreSQL (Prisma) | Relational cohorts, scores, audit log |
| Artefact storage | S3-compatible (AWS S3 or MinIO) | Logs, API traces, manifests |
| Sandbox | Docker + gVisor on dedicated worker VMs; Firecracker later | Strong isolation for untrusted code |
| Code parsing | @babel/parser, TypeScript compiler API, ts-morph | Accurate route and schema extraction |
| Static tools | ESLint, jscpd, gitleaks, npm audit, Semgrep (JS rules) | Proven deterministic signals |
| Runtime testing | Custom HTTP prober, Supertest, mongodb-memory-server | API verification, including harness mode |
| LLM | Claude via API behind a provider abstraction; small model for bulk tasks, large model for review and viva | Long context for code, model routing for cost |
| Retrieval | pgvector embeddings of code chunks | Ask-the-codebase and grounded answers |
| Observability | OpenTelemetry, Grafana, Sentry | Per-stage timing and failure tracking |
| Hosting | AWS Mumbai (ap-south-1) or GCP Mumbai | Latency and data residency for Indian colleges |

**Key internal contracts**

- `ProjectManifest`: layout, packages, entry points, env vars, routes, models, pages.
- `EvidenceBundle`: everything stages 1–5 produced, with stable IDs the AI layer must cite.
- `Finding`: one issue with severity, category, evidence references and source (deterministic or AI).

## Data model

Ten core tables in PostgreSQL (relational for orgs, cohorts and scores) with large artefacts (logs, API traces, ASTs) in object storage referenced by key.

| Entity | Key fields | Notes |
| --- | --- | --- |
| Organization | id, name, plan, settings | College, company or hackathon |
| User | id, org\_id, email, role (admin / evaluator / student) | SSO via Google later |
| Cohort | id, org\_id, name, rubric\_id, deadline | A class, hackathon or hiring round |
| Submission | id, cohort\_id, submitter\_name, repo\_url, commit\_sha, source (url / zip) | One per student or team |
| Evaluation | id, submission\_id, status, stage, started\_at, finished\_at, run\_result, manifest\_key | One per run; re-runs create new rows |
| Finding | id, evaluation\_id, module, category, severity, title, detail, evidence (file, lines, log\_key, trace\_key), source (deterministic / ai) | Every issue in the report |
| Endpoint / Feature | id, evaluation\_id, method, path, handler\_ref, status, latency\_ms, linked\_feature | API and feature map rows |
| Score | id, evaluation\_id, category, raw, weight, weighted, rubric\_version, overridden\_by | Re-computed when weights change |
| VivaQuestion | id, evaluation\_id, question, expected\_answer, code\_ref, difficulty, student\_answer, grade | Live viva in P1 |
| Rubric | id, org\_id, weights (JSON), thresholds, version | Default CodeLens rubric + custom |

Artefact storage layout: `s3://codelens/{org}/{evaluation}/` holding `manifest.json`, `ast-index/`, `logs/`, `api-traces.jsonl`, `report.json`, `report.pdf`.

## Scoring rubric

The default score is out of 100 across six categories; deterministic evidence decides at least 60% of the total so two runs of the same commit score within ±2 points.

| Category | Default weight | Main evidence | Example deductions |
| --- | --- | --- | --- |
| Runnability and setup | 25 | Install / boot logs, fixes needed, README accuracy | −5 per AI fix needed, −10 if README steps fail, 0 if never runs |
| Functionality | 30 | API pass rate, feature map status | Proportional to features verified working |
| Architecture and design | 15 | Layering (routes / controllers / models / services), import graph, AI review | Business logic in routes, God files |
| Security | 10 | npm audit, secrets, auth coverage, validation | Committed `.env`, unprotected write routes, plaintext passwords |
| Engineering practices | 10 | Git history, tests, README, env example, scripts | Single bulk commit, no tests, no `.env.example` |
| Understanding (viva) | 10 | Graded viva answers (when viva is run) | Excluded and weights rescaled if no viva |
|  |  |  |  |

**Rules**

- Hard gates: a project that does not run caps Functionality at 30% of its weight (credit from static analysis only).
- Critical security findings (committed secrets, auth bypass) show a red flag regardless of score.
- Each category shows raw metrics, the formula used and linked evidence; no unexplained numbers.
- Bands: 85–100 Excellent, 70–84 Good, 50–69 Average, below 50 Needs work.
- Evaluators can override any category with a mandatory note; overrides are audited.
- Code quality (lint errors, complexity, duplication, AI review) gets its own report section with findings and evidence, but carries no weight in the score.

## Risks and open questions

The biggest risk is a low auto-run rate; it is tackled first with a benchmark of 150 real repos, the env shim and the setup agent.

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Many repos never boot (broken deps, missing keys) | Core promise fails | Escalation ladder, AI setup agent, mocks for 3rd-party keys, partial reports from static analysis |
| Malicious code in submissions (crypto miners, exfiltration) | Infra abuse, data leak | gVisor / Firecracker isolation, no egress at run time, CPU and time caps |
| AI hallucinated findings | Evaluators lose trust | Evidence-required validator, deterministic-first scoring, "source: AI" labels |
| LLM cost per run too high at scale | Unit economics | AST summaries over raw code, caching by commit hash, small-model routing |
| Scores seen as unfair by students | Disputes, adoption risk | Transparent formulas, evaluator overrides, student feedback view |
| Dependence on one LLM vendor | Outage or price change | Provider abstraction layer from day one |

**Open questions**

- [ ] Pricing model: per evaluation, per student per semester, or per cohort?
- [ ] Self-hosted option for colleges that cannot send code off-premises?
- [ ] Should viva be AI-graded in V1, or questions-only with human grading?
- [ ] Similarity / plagiarism signals: show in V1 or hold until accuracy is proven?
- [ ] Which LMS integration first: Google Classroom or Moodle?
