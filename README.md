# CodeLens

[![CI](https://github.com/SriVignesh-Space/codelens-private/actions/workflows/ci.yml/badge.svg)](https://github.com/SriVignesh-Space/codelens-private/actions/workflows/ci.yml)
![Node](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)

CodeLens takes a Git repository or a zip and returns an evaluation report backed by evidence. The report answers four questions: does the project run, how is it built, do its APIs work, and does the author understand it.

V1 supports **MERN** projects (MongoDB, Express, React, Node.js) only.

---

## Table of contents

- [Features](#features)
- [How it works](#how-it-works)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Usage](#usage)
- [Testing](#testing)
- [Benchmark](#benchmark)
- [Security](#security)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [License](#license)

---

## Features

- **Automatic setup and run.** Installs and boots a MERN project from a repo URL or zip with no manual steps, inside a locked-down sandbox.
- **Project understanding.** Explains the architecture, modules, data models, API surface and feature map, with every point tied to the code.
- **Behaviour checks.** Calls every API endpoint it finds and checks each response.
- **Static analysis and code review.** Uses parsers, linters, and dependency and security scanners, then adds an AI quality review on top of their results.
- **Viva questions.** Writes questions about the student's own code and grades the answers, to check that the author understands it.
- **Clear scoring.** Scores runnability, functionality, design, security and engineering practice against a rubric anyone can read.
- **Reports.** Produces one report to share (web, PDF or CSV export). Every finding links to a file, a log line or an API trace. Evaluators can compare a cohort side by side.
- **Built for organisations.** Google sign-in, orgs and cohorts, audit logs, webhooks, encrypted secrets and DPDP-aligned privacy controls.

Deterministic evidence comes first. The AI explains and judges on top of it and never replaces that evidence. CodeLens recommends a score; a human makes the decision.

## How it works

Each evaluation runs through a pipeline. Every stage is one BullMQ job, and the stages run in this order:

```
ingest → static_analysis → setup → runtime → api_test → understanding → quality_review → viva → scoring
```

| Stage             | What it does                                                                  |
| ----------------- | ----------------------------------------------------------------------------- |
| `ingest`          | Clones the repo or unpacks the zip and detects the layout and package manager |
| `static_analysis` | Runs parsers, linters, and dependency and security scanners                   |
| `setup`           | Installs dependencies and works out the environment inside the sandbox        |
| `runtime`         | Boots the backend and frontend in the sandbox and checks that they are up     |
| `api_test`        | Finds the API routes and calls each one                                       |
| `understanding`   | AI summary of the architecture, features and diagrams                         |
| `quality_review`  | AI code review built on the static and runtime evidence                       |
| `viva`            | Writes viva questions from the code and grades the answers                    |
| `scoring`         | Applies the rubric and builds the final report                                |

Each stage's result is saved to Postgres before the next stage is queued. Large artefacts go to S3-compatible storage. A failed evaluation can be retried from the stage that failed; finished stages are kept and do not run again.

## Tech stack

| Area           | Technology                                                   |
| -------------- | ------------------------------------------------------------ |
| Language       | TypeScript (Node.js 22+)                                     |
| API            | Express                                                      |
| Worker / queue | BullMQ on Redis                                              |
| Web UI         | React, Vite, Tailwind CSS                                    |
| Database       | PostgreSQL 16 (pgvector) via Prisma                          |
| Storage        | S3-compatible (SeaweedFS for local development)              |
| Sandbox        | Disposable Docker containers, gVisor (`runsc`) for isolation |
| AI             | Anthropic Claude (production) or Groq (development)          |
| Contracts      | Zod                                                          |
| Tooling        | npm workspaces, Vitest, ESLint, Prettier, GitHub Actions     |

## Repository layout

```
.
├── apps/
│   ├── api/            # Express API: submissions, auth, cohorts, reports, webhooks
│   ├── worker/         # BullMQ worker: runs the pipeline stages
│   └── web/            # React + Vite evaluator and student UI
├── packages/
│   ├── shared/         # Zod contracts shared by everything (manifest, findings, stages)
│   ├── db/             # Prisma schema, migrations, seed and client
│   ├── server/         # Node helpers for API and worker: logger, S3, queue, secrets
│   ├── sandbox/        # Locked-down Docker/gVisor sandboxes for student projects
│   ├── analyzers/      # Static analysers
│   ├── setup/          # Dependency install and environment setup
│   ├── runtime/        # Boot, probe and API-test harness
│   ├── ai/             # LLM providers, routing, budgets and caching
│   ├── understanding/  # Architecture, feature map and diagrams
│   ├── review/         # AI code review and similarity signals
│   ├── viva/           # Viva question writing and grading
│   ├── scoring/        # Rubric and scoring
│   └── report/         # Report building, PDF, retention and webhooks
├── benchmark/          # Hand-labelled MERN repo set and benchmark runners
├── tests/              # Integration and sandbox test suites
├── infra/              # Local infrastructure config (SeaweedFS)
├── scripts/            # Sandbox host setup scripts
└── docs/               # PRD, phase checklists, security and dev guides
```

## Getting started

### Prerequisites

- **Node.js 22+** (see [`.nvmrc`](.nvmrc))
- **Docker** with Docker Compose, for Postgres, Redis, S3 and the sandboxes
- **gVisor** (`runsc`) for strong sandbox isolation. Linux, or WSL2 on Windows. See [docs/dev/sandbox-host.md](docs/dev/sandbox-host.md).

### Installation

```bash
# 1. Clone the repository
git clone https://github.com/SriVignesh-Space/codelens-private.git
cd codelens-private

# 2. Create your local config
cp .env.example .env

# 3. Install dependencies
npm install

# 4. Start Postgres, Redis and S3 (SeaweedFS)
npm run infra:up

# 5. Set up the database
npm run db:generate
npm run db:migrate
npm run db:seed

# 6. Build the sandbox images (once)
npm run sandbox:images
```

### Running locally

Run each service in its own terminal:

```bash
npm run dev:api      # API on http://localhost:4000
npm run dev:worker   # pipeline worker
npm run dev:web      # web UI on http://localhost:5173
```

The web dev server forwards `/api` to the API. To stop the infrastructure, run `npm run infra:down`.

## Configuration

All configuration lives in `.env`. [`.env.example`](.env.example) lists every variable with comments. The main ones:

| Variable                                           | Purpose                                                                    |
| -------------------------------------------------- | -------------------------------------------------------------------------- |
| `DATABASE_URL`                                     | PostgreSQL connection string                                               |
| `REDIS_URL`                                        | Redis for the BullMQ queue                                                 |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_*`                 | Artefact storage                                                           |
| `API_PORT`, `API_HOST`, `APP_ORIGIN`               | API listener and the web app's origin                                      |
| `AUTH_COOKIE_SECRET`                               | Signs the sign-in cookie (required in production)                          |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`         | Google sign-in                                                             |
| `ENV_ENCRYPTION_KEY`, `KEY_PROVIDER`               | Encryption at rest for evaluator-supplied `.env` values (local or GCP KMS) |
| `SANDBOX_DOCKER`, `SANDBOX_RUNTIME`                | Docker CLI and runtime (`runsc` for gVisor, `runc` for development only)   |
| `AI_PROVIDER`, `ANTHROPIC_API_KEY`, `GROQ_API_KEY` | AI layer. With no provider or key, the AI stages are skipped.              |
| `AI_ZERO_DATA_RETENTION`                           | Must be `confirmed` before production runs the AI stages                   |
| `PDF_CHROMIUM_PATH`                                | Chromium or Edge used for PDF reports                                      |

Never commit `.env` or real keys. Generate secrets with `openssl rand -base64 32`.

## Usage

### Web UI

Open http://localhost:5173 and sign in. In development, `DEV_LOGIN` lets you sign in as any seeded user. Then create a cohort, start a new evaluation from a repo URL or zip, and follow it stage by stage until the report is ready.

### API

| Endpoint                        | What it does                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `POST /evaluations` (JSON)      | `{ repoUrl, submitterName, branch?, commitSha?, cohortId? }`. Queues an evaluation and returns `202 { id }`. |
| `POST /evaluations` (multipart) | Field `file` (a `.zip` of 200 MB or less) plus `submitterName` and optional `cohortId`                       |
| `GET /evaluations/:id`          | Status, current stage, and each stage's state, timing, errors and artefact keys                              |
| `POST /evaluations/:id/retry`   | Resumes a failed evaluation from the stage that failed                                                       |
| `GET /health`                   | Checks that the database and queue can be reached                                                            |

```bash
curl -X POST localhost:4000/evaluations \
  -H 'content-type: application/json' \
  -d '{"repoUrl":"https://github.com/<owner>/<repo>","submitterName":"Asha"}'
```

### Admin CLI

```bash
npm run org:create        # create an organisation
npm run secrets:rewrap    # re-encrypt stored secrets after changing KEY_PROVIDER
```

## Testing

| Command                    | What it runs                                                          | Needs                     |
| -------------------------- | --------------------------------------------------------------------- | ------------------------- |
| `npm test`                 | Unit tests                                                            | Nothing                   |
| `npm run test:integration` | The full pipeline against real Postgres, Redis and S3                 | `npm run infra:up`        |
| `npm run test:sandbox`     | Malicious-repo suite, which checks that the sandbox contains each one | Sandbox images and gVisor |
| `npm run lint`             | ESLint                                                                | –                         |
| `npm run format:check`     | Prettier                                                              | –                         |
| `npm run typecheck`        | TypeScript across all workspaces                                      | –                         |

Before pushing:

```bash
npm run lint && npm run format:check && npm run typecheck && npm test && npm run test:integration
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs all of these, plus the gVisor sandbox gate.

## Benchmark

[`benchmark/`](benchmark) holds a hand-labelled set of real MERN repos. It measures the main V1 target: **at least 70% of supported repos run with no human input.** There is a runner for each pipeline stage (`bench:install`, `bench:boot`, `bench:runtime`, `bench:api`, `bench:ai`, `bench:review`, `bench:viva`, `bench:scoring`, `bench:e2e`, …). See [benchmark/README.md](benchmark/README.md) for how to add and label repos.

## Security

- Student projects run **only** inside disposable, network-restricted sandboxes. Never run a submitted project, or the fixtures in `tests/sandbox/fixtures`, outside one.
- Evaluator-supplied `.env` values are encrypted at rest with envelope encryption. They are never logged and never sent to the LLM.
- Production refuses weaker settings: the `runc` sandbox runtime, the local key provider, dev login, and AI providers that do not confirm zero data retention.

See [docs/security.md](docs/security.md) and [docs/dpdp.md](docs/dpdp.md) for details.

## Documentation

| Document                                             | Contents                                 |
| ---------------------------------------------------- | ---------------------------------------- |
| [docs/PRD.md](docs/PRD.md)                           | Product requirements for V1 (MERN)       |
| [docs/phases/](docs/phases)                          | Checklists for each phase (0–15)         |
| [docs/security.md](docs/security.md)                 | Security model                           |
| [docs/dpdp.md](docs/dpdp.md)                         | Data protection (DPDP Act) compliance    |
| [docs/dev/sandbox-host.md](docs/dev/sandbox-host.md) | Setting up the sandbox host              |
| [CONTRIBUTING.md](CONTRIBUTING.md)                   | Workflow, pipeline rules and conventions |

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. In short:

- Branch off `main` as `feat/…`, `fix/…`, `chore/…` or `docs/…`.
- Use [Conventional Commits](https://www.conventionalcommits.org/), e.g. `feat(worker): add retry backoff`.
- Pipeline stage handlers must be idempotent.
- Merge through a squash-merged PR once CI passes.

## License

This is a private, proprietary repository. All rights reserved. It may not be copied, used or distributed without permission.
