# Phase 0: Foundations

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN).
Tick each box when it's done. Don't start Phase 1 until the exit gate passes.

**Order of work:** the biggest risk is a low auto-run rate, so the benchmark, ingestion, setup and runtime come first. AI layers come after the evidence they depend on.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## 0.1 Repo and tooling

- [x] Monorepo layout: `apps/web`, `apps/api`, `apps/worker`, `packages/shared` (types/contracts), `packages/analyzers`
- [x] TypeScript config, ESLint, Prettier, shared `tsconfig`
- [x] Git repo, branch strategy, commit conventions
- [x] CI: lint, type-check, test on every PR
- [x] `.env.example` for CodeLens itself, and secrets handling for local dev

## 0.2 Local infrastructure (docker-compose for dev)

- [x] PostgreSQL + Prisma
- [x] Redis + BullMQ
- [x] S3-compatible artefact storage — _SeaweedFS instead of MinIO (see build notes)_
- [ ] Docker available to the worker (gVisor `runsc` runtime on Linux worker host) — _Docker + runc verified on dev; gVisor needs a Linux host ([guide](../dev/sandbox-host.md))_

## 0.3 Shared contracts (`packages/shared`)

- [x] `ProjectManifest` schema (Zod): layout, packages, entry points, env vars, routes, models, pages
- [x] `EvidenceBundle` schema with stable evidence IDs
- [x] `Finding` schema: severity, category, evidence refs, source (`deterministic` / `ai`)
- [x] Stage status type: `Completed` / `Skipped (reason)` / `Failed`

## 0.4 Data model (Prisma)

- [x] Organization, User, Cohort, Submission, Evaluation
- [x] Finding, Endpoint/Feature, Score, VivaQuestion, Rubric
- [x] Migrations + seed (default org, default rubric)
- [x] Artefact key layout: `{org}/{evaluation}/manifest.json`, `ast-index/`, `logs/`, `api-traces.jsonl`, `report.json`, `report.pdf`

## 0.5 Benchmark set (start early, grows over time)

- [ ] Collect 150 real MERN repos (student, hackathon, tutorial-based) — _91 / 150 so far (Phase 2)_
- [x] Label each: layout, expected to run (y/n), known issues — _layout + PM labelled; "expected to run" needs someone to try each repo_
- [x] Cover all 4 supported layouts and npm / yarn / pnpm
- [x] Benchmark runner script that reports auto-run rate per build

---

## Exit gate 0

- [x] `docker compose up` brings up all infra
- [x] Prisma migrations apply
- [x] Contracts compile and are shared by API and worker
- [x] ≥ 50 benchmark repos labelled — _91 (Phase 2)_

---

## Build notes

Decisions made while building this phase:

- **npm workspaces** instead of pnpm/yarn: npm ships with Node, so there's nothing extra to install.
- **Prisma lives in `packages/db`** so the API and the worker share one client and schema.
- **Packages export TypeScript source.** Apps run it through `tsx` and Vite, so there's no build step between packages in dev.
- **Postgres image is `pgvector/pgvector:pg16`** so Phase 10's code search needs no infra change.
- **gVisor only runs on a Linux worker host.** On Windows/macOS dev machines the worker falls back to `runc` (see [sandbox-host.md](../dev/sandbox-host.md)). Real isolation is Phase 4.
- **Vite 7 + Vitest 5.** Upgrading Vitest removed two critical `npm audit` findings. What's left (Prisma CLI, ESLint) only runs on dev machines and is fixed by future major upgrades.
- **SeaweedFS replaces MinIO for local S3.** MinIO stopped publishing free Docker images in late 2025, so the images no longer pull. SeaweedFS (pinned to `4.50`) speaks the same S3 API, so app code is unchanged; production still targets AWS S3. Dev credentials are in `infra/seaweedfs/s3.json` and must match `S3_*` in `.env`.
- **The init migration was generated without a database** (`prisma migrate diff`). It gets applied with `npm run db:migrate`.

## Status

| Check                                                                  | State                           |
| ---------------------------------------------------------------------- | ------------------------------- |
| Lint, format, type-check, tests (12), web build                        | Passing                         |
| `docker compose up` (Postgres, Redis, SeaweedFS + bucket)              | Passing                         |
| Migrations, seed (safe to re-run), schema matches migration            | Passing                         |
| API `/health` reports the database up; a queued job reaches the worker | Passing                         |
| S3 put/get/delete; wrong credentials rejected (403)                    | Passing                         |
| Sandbox check (runc on Docker Desktop)                                 | Passing                         |
| gVisor on a Linux worker host                                          | Not done: needs a Linux machine |
| Benchmark                                                              | 91 repos labelled (Phase 2)     |
