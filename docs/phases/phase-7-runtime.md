# Phase 7: M4 Runtime verification

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), section M4.
Builds on Phase 6's boot result (the M3a fallback ladder). Tick each box when it's done. Don't start Phase 8 until the exit gate passes.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Start MongoDB, backend, frontend in one sandbox (per layout run strategy)
- [x] **P0** Port detection from logs and code
- [x] **P0** Health check: backend responds, frontend serves HTML, no crash in first 60 s
- [x] **P0** Capture stdout/stderr, startup time, crash stack traces
- [x] **P0** Classify: Running / Partially running / Failed (root-cause category)
- [x] **P1** Seed data: run project seed script, else generate minimal docs from Mongoose schemas

---

## Exit gate 7 (key milestone)

- [x] **Auto-run ≥ 70%** on the benchmark with no human input — **49/65 (75.4%) Running** (2026-11-08)

**What counts as auto-run:** the run is classified **Running**. That means the backend booted for real (Tier 1 or 2, not the harness) and was still alive and answering 60 s after it started, and the frontend served an HTML page (when the project has one), also still up 60 s after it started. No `.env`, no evaluator input. Partially running is reported but does not count.

---

## How it works (`packages/runtime`)

One sandbox per run: the app container (the install's volume, no internet) plus the sandbox's own MongoDB container. `runProject` (`run.ts`) → `runVerification` (`verify.ts`). The sandbox deadline is 25 minutes (PRD: 30 minutes per run, install included).

**1. Backend** (`boot.ts`, Phase 6 ladder). If the start command's entry file is a build output that isn't in the repo (e.g. `dist/index.js`) and the package has a `build` script, the build runs first. Then Tier 1 → 2 → 3 as before.

**2. Seed data** (`seed.ts`, `shim/seed.cjs`), when the backend uses MongoDB:

- **Project script first:** a `seed` / `data:import` / `db:seed`-style script (never one that destroys, deletes or drops), else a `seeder.js` / `seed.js` file that touches the database. It runs with the shim, so it writes to the sandbox MongoDB.
- **Generated otherwise** (or when the script inserted nothing):
  - **From the schemas:** the project's own model files are loaded with its own mongoose. Each empty collection gets 2 documents built from the real schema: enum values, min/max, min/max length, lowercase, nested and array sub-documents, and refs between the seeded documents.
  - **Validation and hooks run:** `Model.create` runs the project's validation and hooks (e.g. password hashing). A document the schema still rejects is inserted raw, and that is reported.
  - **Fallback:** if no model file loads, documents are built from the static field list instead.
- **Evidence:** documents are counted per `db.collection` before and after seeding.

**3. Frontend** (`frontend.ts`), per layout. It stops at the first step that serves HTML:

| Step              | When                                                              | What                                                                                                                                                                                                                     |
| ----------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backend serves it | single package                                                    | `GET /` on the backend already returns the built page                                                                                                                                                                    |
| Dev server        | split / nested client / workspaces (and single package otherwise) | the script that runs vite / react-scripts / craco / webpack serve / parcel (`dev`, `start`…), else `npx vite` / `npx react-scripts start`                                                                                |
| Build + static    | the dev server fails                                              | `npm run build`, then `shim/static-server.cjs` serves `dist/` or `build/` (unknown paths → `index.html`; `/api/...` passed to the backend, like the dev proxy). For a single package, the backend is checked again first |

- **Frontend env:** stand-ins for `REACT_APP_*` / `VITE_*` keys (API URLs → the backend's port, client URLs → the frontend's). Also `PORT=3000` (3001 if the backend took 3000), `BROWSER=none`, and `DANGEROUSLY_DISABLE_HOST_CHECK=true` (CRA 5 with a `proxy` field crashes without a host otherwise).
- **Old webpack:** webpack 4 / react-scripts ≤ 4 on Node 17+ get `--openssl-legacy-provider`. The same retry happens whenever the log shows `ERR_OSSL_EVP_UNSUPPORTED`.
- **Shim mode `frontend`:** env stand-ins and the listen log only.

**4. Ports** (`ports.ts`, `shim/probe.cjs`). The probe tries, in order:

| Source     | Example                                                                                                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `listen`   | the shim's hook on `net.Server.listen` (the port the server really bound)                                                                                                                                                                                                |
| `log`      | `Server running on port 8000`, `Local: http://localhost:5173/` in the app's own output                                                                                                                                                                                   |
| `code`     | backend: `app.listen(8000)`, `process.env.PORT \|\| 5000`, `const PORT = 4000`, `port: 8080` in the entry and config-like files; frontend: `--port` / `PORT=` in the script, `port:` in vite / webpack config, then the tool default (CRA 3000, Vite 5173, webpack 8080) |
| `fallback` | common ports, after 10 s                                                                                                                                                                                                                                                 |

The port that answered and its source are recorded. Frontend probing ignores the backend's port and waits up to 60 s per request (webpack holds requests until the first compile is done).

**5. Health check** (`verify.ts`). Each part is checked again **60 s after it started**:

- **Alive:** the process has not exited.
- **Answering:** the backend answers HTTP on the same port (any status); the frontend still returns HTML.

Startup time is the time from launch to the first answer.

**6. Crash capture** (`classify.ts`). For every failed process:

- **Error line:** the last line that looks like an error.
- **Stack:** the `at …` lines after it (up to 15; Node's "Require stack" lines are skipped).
- **Tail:** the last 12 lines of output, for silent exits.

All stdout/stderr is kept (evaluator values redacted).

**7. Classification:**

| Status            | Meaning                                                                               |
| ----------------- | ------------------------------------------------------------------------------------- |
| Running           | backend Tier 1–2 healthy after 60 s, and frontend healthy (or no frontend)            |
| Partially running | something is up: the backend only in the harness, or one of backend / frontend failed |
| Failed            | nothing is up                                                                         |

Every part that isn't up gets a **root cause**:

| Category                                                          | Typical log                                                                        |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `install_failed`                                                  | (setup)                                                                            |
| `no_backend`, `no_entry`                                          | (detection)                                                                        |
| `missing_module`                                                  | `Cannot find module`, `ERR_MODULE_NOT_FOUND`                                       |
| `module_system`                                                   | `Cannot use import statement outside a module`, `does not provide an export named` |
| `syntax_error`                                                    | `SyntaxError`                                                                      |
| `build_required`                                                  | `@prisma/client` not generated, missing `dist/`                                    |
| `missing_config`                                                  | `Configuration property "x" is not defined`, "… must be set"                       |
| `database`                                                        | `MongooseServerSelectionError`, auth failed                                        |
| `external_service`                                                | Redis / Kafka / `ECONNREFUSED` to another host                                     |
| `port_in_use`                                                     | `EADDRINUSE`                                                                       |
| `node_version`                                                    | native WebSocket missing, `ERR_OSSL_EVP_UNSUPPORTED`                               |
| `sandbox_limit`                                                   | out of memory, sandbox stopped                                                     |
| `runtime_error`                                                   | any other error at startup                                                         |
| `exited_cleanly` / `exited_silently`                              | exit 0 / non-zero with no error line                                               |
| `crashed_after_start` / `stopped_answering`                       | was up, then died or went quiet within 60 s                                        |
| `no_http`                                                         | never answered                                                                     |
| `no_frontend_script`, `frontend_build_failed`, `frontend_no_html` | frontend only                                                                      |

**8. Result and findings.** `runtime/run.json`, `runtime/boot.json` (Phase 6), logs `logs/boot-tierN.log`, `logs/run-frontend.log`, `logs/run-seed.log`, `logs/run-prebuild.log`. Findings, module **M4** (M3a findings are unchanged):

| Finding                                                               | Severity                      |
| --------------------------------------------------------------------- | ----------------------------- |
| Project runs: health check passed                                     | info                          |
| Project only partly runs                                              | medium                        |
| Project does not run                                                  | high                          |
| One per root cause, citing the crash lines (error + stack) of the log | backend high, frontend medium |
| Frontend dev server failed, the build was served instead              | low                           |
| Backend had to be built first / backend build failed                  | info / medium                 |
| Seeded by the project's script / generated documents (listed)         | info                          |
| Seed script failed                                                    | low                           |

**Shim changes:**

- **node-config:** `config.get('mongoURI')` with no `config/default.json` (often git-ignored) now returns a typed stand-in instead of throwing. Listed as `config:mongoURI` with the other stand-ins.
- **Package managers left alone:** the shim does nothing inside npm / npx / yarn / pnpm's own process. Wrapping their `process.env` made every npm command exit 1 silently (this also affected Phase 6's `npm start` / `npx tsx` plans).
- **Writes to `process.env`:** the stand-in proxy now passes writes, `defineProperty` and `delete` straight to the real env. Before, `process.env.NODE_ENV = 'production'` on an existing key threw "'process.env' only accepts a configurable, writable, and enumerable data descriptor", which broke every CRA / webpack build.

**Worker:** `apps/worker/src/runtime.ts` now calls `runProject`; the stage still always completes.

## Benchmark (exit gate)

Run: `npm run bench:runtime -- --concurrency 2` (gVisor `runsc`, no internet in the sandbox, no `.env`). Same 65 repos as Phases 5–6.

**Result (2026-11-08, `benchmark/results/runtime-2026-11-08T14-28-37-095Z.json`): gate passed.**

|                         | Repos  | % of 65   |
| ----------------------- | ------ | --------- |
| **Running** (gate)      | **49** | **75.4%** |
| Partially running       | 11     | 16.9%     |
| Failed                  | 2      | 3.1%      |
| Not installed (Phase 5) | 3      | 4.6%      |

Running among installed repos: 49/62 (79.0%). Running or partially running: 60/65 (92.3%).

| Layout                    | Repos | Running | Partial |
| ------------------------- | ----- | ------- | ------- |
| split_folders             | 32    | 28      | 4       |
| root_server_nested_client | 16    | 14      | 0       |
| workspaces                | 14    | 6       | 7       |
| single_package            | 3     | 1       | 0       |

- **Backend tier:** Tier 1 = 47, Tier 2 = 3, Tier 3 (harness) = 4, Tier 4 = 8.
- **Frontend:** dev server 54, build + static server 4, served by the backend 1, no HTML 3.
- **Seed:** project script 8, generated from schemas 42, none 9 (no MongoDB use, or the backend never started).
- **Timing:** startup to first answer, backend p50 2.7 s (max 41 s), frontend p50 2.6 s (max 89 s). Whole repo (install + run + 60 s health window): p50 127 s, max 695 s.

**Why the 16 others don't count:**

| Repo                                                                   | Status        | Root cause                                                                                   |
| ---------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------------- |
| lebrancconvas-mern-turbo-template                                      | Partial       | `no_http`: Turborepo backend never answered (workspace packages not built)                   |
| pavelbeard-mern-news-turborepo                                         | Partial       | `build_required`: `apps/api/dist/index.js` needs a workspace build                           |
| sahilghanmode-codeclash                                                | Partial       | `build_required`: `@prisma/client` not generated (needs network for engines)                 |
| aargon007-mern-boilerplate                                             | Partial       | `runtime_error`: env schema wants `BCRYPT_SALT_ROUNDS` as a number                           |
| mudiman-todo-mern-dt                                                   | Partial       | `missing_module`: imports `todocontroller.js`, file is `todoController.js` (breaks on Linux) |
| abhishekyadav620-neurolearn                                            | Partial       | `module_system`: imports an export the validator file doesn't have (project bug)             |
| adityakumarsinghcoder-wildtrail-fsd-project                            | Partial       | `no_http`: only answered in the harness                                                      |
| karthikeyan28108-campushub                                             | Partial       | `runtime_error`: key must be base64 of exactly 32 bytes                                      |
| mohammedbishir-helixo-countdown-timer                                  | Partial       | `runtime_error`: Shopify API library needs real keys                                         |
| thekunaal-mern-blogging-website                                        | Partial       | `exited_cleanly`: `server/server.js` is empty in the repo                                    |
| krishnaacharyaa-wanderlust                                             | Partial       | `frontend_build_failed`: native binding missing for the frontend toolchain                   |
| shamahoque-mern-social                                                 | Failed        | `module_system` (backend); SSR build has no `index.html`                                     |
| amaan2t3-portfolio-aman                                                | Failed        | `node_version`: Supabase needs Node 22's native WebSocket; no Node version declared          |
| bradtraversy-proshop-v2, sandermoen-instaclone, akalanka47000-tasklist | Not installed | install failures (Phase 5)                                                                   |

**Fixed during the benchmark:**

- The `process.env` write bug above: all 13 repos it hit in the first run went from Partial to Running.
- A crash in the frontend root-cause code when a build succeeded but no page was served (hashnode-mern-starter, shamahoque-mern-social).

**Left for later:**

- Building workspace packages before the backend in Turborepo-style monorepos (2 repos).
- Choosing Node 22 when a dependency needs native WebSocket.
- Typed stand-ins that match how a key is decoded (base64 vs hex vs raw).
