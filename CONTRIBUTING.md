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

## Layout

| Path                 | What it is                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------- |
| `apps/api`           | Express API: accepts submissions, serves reports                                                  |
| `apps/worker`        | BullMQ worker: runs pipeline stages inside the sandbox                                            |
| `apps/web`           | React + Vite evaluator UI                                                                         |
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
npm run lint && npm run format:check && npm run typecheck && npm test
```
