# Contributing to CodeLens

## Setup

```bash
cp .env.example .env
npm install
npm run infra:up
npm run db:migrate
npm run db:seed
```

Then run the services you need: `npm run dev:api`, `npm run dev:worker`, `npm run dev:web`.

## API quick reference

| Endpoint                        | What it does                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `POST /evaluations` (JSON)      | `{ repoUrl, submitterName, branch?, commitSha?, cohortId? }`. Queues a new evaluation and returns `202 { id }`. |
| `POST /evaluations` (multipart) | Field `file` (a .zip of 200 MB or less) plus `submitterName` and optional `cohortId`.                           |
| `GET /evaluations/:id`          | Status, current stage, and each stage's state, timing, error or skip reason, and artefact keys.                 |
| `POST /evaluations/:id/retry`   | Resumes a failed evaluation from the stage that failed. Finished stages are kept.                               |
| `GET /health`                   | Database and queue reachability.                                                                                |

```bash
curl -X POST localhost:4000/evaluations -H 'content-type: application/json'   -d '{"repoUrl":"https://github.com/<owner>/<repo>","submitterName":"Asha"}'
```

## Pipeline rules (for anyone writing a stage)

- Each stage is one BullMQ job. When it finishes, it enqueues the next stage.
- A stage's result is saved to Postgres (`Evaluation.stageStatuses`) before the next stage is queued.
- Completed and skipped stages never run again, so retries and re-delivered jobs are safe.
- **Handlers must be idempotent:** the same input must write the same artefact keys. A worker crash can re-run a stage.
- Write large outputs to S3 under `artefactKeys(org, evaluation)` and return their keys. Don't put large data in Postgres.

## Tests

- `npm test` runs the unit tests and needs no services.
- `npm run test:integration` runs the full pipeline against real Postgres, Redis and S3, so run `npm run infra:up` first. It uses its own queue prefix, so a running dev worker won't pick up its jobs.

## Sandbox

Evaluated projects run only inside sandboxes (`packages/sandbox`). Set the host in `.env` (see [docs/dev/sandbox-host.md](docs/dev/sandbox-host.md)), build the images once with `npm run sandbox:images`, and run the malicious-repo suite with `npm run test:sandbox`. **Never run a student project, or the fixtures in `tests/sandbox/fixtures`, outside a sandbox.**

## Layout

| Path                 | What it is                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/api`           | Express API: accepts submissions, serves reports                                                  |
| `apps/worker`        | BullMQ worker: runs pipeline stages inside the sandbox                                            |
| `apps/web`           | React + Vite evaluator UI                                                                         |
| `packages/sandbox`   | Disposable, locked-down Docker sandboxes (gVisor) for running student projects                    |
| `packages/server`    | Node-only helpers for API + worker: logger, S3 storage, queue                                     |
| `packages/shared`    | Zod contracts shared by everything (`ProjectManifest`, `EvidenceBundle`, `Finding`, stage status) |
| `packages/db`        | Prisma schema, migrations, seed and client                                                        |
| `packages/analyzers` | Static analysers (Phases 2–3)                                                                     |
| `benchmark`          | Labelled MERN repo set and runner                                                                 |
| `docs`               | PRD, phase checklists, dev guides                                                                 |

## Branches

- `main` is always green and deployable.
- Work on short-lived branches off `main`: `feat/<thing>`, `fix/<thing>`, `chore/<thing>`, `docs/<thing>`.
- Merge through a PR once CI passes. Squash-merge so each PR is one commit on `main`.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<scope>): <summary>
```

- **type:** `feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `perf`
- **scope:** the app or package, e.g. `api`, `worker`, `web`, `shared`, `db`, `analyzers`, `bench`
- Example: `feat(shared): add ProjectManifest schema`

## Secrets

- `.env` is gitignored; only `.env.example` is committed. Add every new variable there with a safe placeholder.
- Never put real keys in code, tests, fixtures or logs.
- Evaluator-supplied `.env` values are encrypted at rest and are never logged or sent to the LLM.

## Before pushing

```bash
npm run lint && npm run format:check && npm run typecheck && npm test && npm run test:integration
```
