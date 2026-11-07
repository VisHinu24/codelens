# Phase 1: Pipeline skeleton

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN).
Tick each box when it's done. Don't start Phase 2 until the exit gate passes.

---

## Checklist

- [x] API: `POST /evaluations` (repo URL or zip) → creates Submission + Evaluation → enqueues job
- [x] Zod validation on all API inputs
- [x] Worker consumes jobs; stage-level jobs (one BullMQ job per stage)
- [x] Each stage is idempotent and resumable; results persisted per stage
- [x] Evaluation status/stage updates visible via `GET /evaluations/:id`
- [x] Artefacts written to S3 (SeaweedFS locally), referenced by key in Postgres
- [x] Basic structured logging + per-stage timing

---

## Exit gate 1

- [x] Submitting a URL creates an evaluation that moves through stub stages to `completed`
- [x] A crash in one stage keeps earlier stage results

---

## Build notes

- **One BullMQ job per stage, chained.** When a stage finishes it saves its result to Postgres, then enqueues the next stage. Job IDs are `<evaluationId>-<stage>`, so a stage can't be queued twice.
- **Resume = skip finished stages.** Completed and skipped stages are never re-run. `POST /evaluations/:id/retry` restarts from the first unfinished stage. A re-delivered job (e.g. after a worker crash) also just moves on.
- **Stage results live in `Evaluation.stageStatuses`** (JSON, merged atomically per stage). Each entry is `running`, `completed` (with timing and artefact keys), `skipped` (with reason) or `failed` (with error and attempt). No schema migration was needed.
- **Stage handlers must be idempotent.** The stubs write `{org}/{evaluation}/stages/<stage>.json` with fixed content, so re-running overwrites the same object.
- **Each stage gets 2 tries** with exponential backoff before it's marked failed (configurable per queue).
- **Viva stub returns `skipped`**, so partial reports (Completed / Skipped / Failed) are exercised from day one.
- **Zip uploads** stream to disk (200 MB cap), are checked for a zip signature, then uploaded to `{org}/uploads/<id>/source.zip`. They belong to the submission, so re-runs reuse them.
- **Repo URLs:** https GitHub/GitLab only, normalised, and rejected if they contain credentials. Branch names can't start with `-` or contain `..`, so they can't be used as git options when cloning in Phase 2.
- **No auth yet:** every request belongs to `DEFAULT_ORG_ID` until Phase 15.
- **New package `packages/server`:** Node-only helpers (pino logger, S3 storage, queue) shared by the API and worker.
- **Bugs fixed along the way:**
  - Phase 0 passed `{ url }` to the Redis client, which ignored it. It only worked because Redis was on the default port. `redisConnection()` now parses the full URL.
  - A repo URL like `git@github.com:…` made validation throw (500) instead of returning 400. Found by a unit test and fixed.

## How to try it

```bash
npm run infra:up
npm run dev:api        # terminal 1
npm run dev:worker     # terminal 2
curl -X POST localhost:4000/evaluations -H 'content-type: application/json' \
  -d '{"repoUrl":"https://github.com/<owner>/<repo>","submitterName":"Asha"}'
curl localhost:4000/evaluations/<id>
```

## Status

| Check                                                                    | State                                                         |
| ------------------------------------------------------------------------ | ------------------------------------------------------------- |
| Lint, format, type-check                                                 | Passing                                                       |
| Unit tests (26)                                                          | Passing                                                       |
| Integration tests (14): full run, crash + resume, zip upload, validation | Passing against real Postgres, Redis, S3                      |
| Manual run with dev API + worker                                         | 9 stages completed in ~0.2 s; JSON logs with per-stage timing |
| CI integration job (docker compose on GitHub Actions)                    | Added; runs on the first push                                 |
