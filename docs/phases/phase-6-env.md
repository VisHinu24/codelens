# Phase 6: M3a Environment variables (no `.env` needed)

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), section M3a.
Tick each box when it's done. Don't start Phase 7 until the exit gate passes.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Type inference per key: `MONGO_URI` → sandbox Mongo, `*_SECRET` → 64-char random, `PORT` → free port, `*_URL` → local URL, bool/number from code comparisons
- [x] **P0** `codelens-shim.js` via `node --require`: `process.env` Proxy fills missing keys with typed defaults and logs them
- [x] **P0** Shim redirects `mongoose.connect` / `MongoClient` to sandbox DB
- [x] **P0** Shim intercepts outbound HTTP (nock / undici mock agent): Stripe, Cloudinary, SMTP, OpenAI, etc. get canned success; every mocked call recorded
- [x] **P1** Shim converts startup `process.exit()` into a logged error
- [x] Fallback ladder implemented:
  - [x] Tier 1 Full boot → **Verified**
  - [x] Tier 2 Guarded boot → **Verified (mocked services)**
  - [x] Tier 3 Harness mode: capture Express `app` (hook `app.listen` / import routers), Supertest + mongodb-memory-server → **Verified in harness**
  - [x] Tier 4 Static only → **Not executed (reason)**
- [x] Every synthesised or mocked value listed for the report
- [x] Evaluator-supplied `.env` values: encrypted at rest, injected at run time only, never logged or sent to LLM
- [x] Supplying real values later re-runs only stages 4–5

---

## Exit gate 6

- [x] Repos with no `.env` reach Tier 1–3 on ≥ 70% of the benchmark

---

## How it works (`packages/runtime`)

The runtime stage boots the backend in the installed sandbox (the volume the setup stage kept), with **no `.env`** and no internet.

**1. Values chosen before start** (`env.ts`, `shim/synth.cjs`): every key static analysis found (backend side) gets a stand-in. Evaluator values win.

| Type (from name + usage)                   | Stand-in                                                                                                   |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `mongo_uri` (`MONGO_URI`, `DATABASE_URL`…) | `mongodb://mongo:27017/codelens` (the sandbox MongoDB)                                                     |
| `secret` (`*_SECRET`, `*_KEY`, `*TOKEN`…)  | 64 hex chars, stable per evaluation (HMAC of the evaluation id); `sk_test_…` for Stripe, `sk-…` for OpenAI |
| `port`                                     | `PORT` → 5000; client ports → 3000                                                                         |
| `url`                                      | client/origin URLs → `http://localhost:3000`, others → `http://localhost:5000`; `*_HOST` → `localhost`     |
| `boolean` / `number`                       | `false` / `10` (`3600` for expiries, `100` for limits)                                                     |
| `email` / other                            | `codelens@example.com` / `codelens` (`1d` for `*_EXPIRE`)                                                  |

`NODE_ENV=development`. Values reach the app through a private file in the sandbox (`umask 077`, written via stdin), never a command line.

**2. The shim** (`shim/shim.cjs`, preloaded with `--require` into every Node process of the app, Node 16–22, no dependencies):

- **`process.env` Proxy:** a key the project's own code reads (stack check: not `node_modules`, not Node) that nobody set gets a typed stand-in and is logged. Machine/platform keys (`NODE_*`, `DEBUG`, `VERCEL`, `HEROKU`…) are never invented: that would change behaviour.
- **MongoDB redirect:** `mongoose.connect` / `createConnection` and `MongoClient` (driver 3.x getter-less and 4.x+ getter exports) always connect to the sandbox MongoDB; the database name is kept, TLS/auth/replica-set options are dropped. The original URI is logged with credentials masked. Mongoose ≤ 5 / driver ≤ 3 get MongoDB 5.0 (6+ dropped their wire protocol), others 7.0.
- **(guarded) HTTP mocks:** `http(s).request/get` and `fetch` to any non-local host go to a local mock server (`shim/mock-server.cjs`) that answers like the real service (Stripe objects, OpenAI chat completions, Cloudinary uploads, SendGrid, Twilio, Razorpay; `{success:true}` otherwise) and records method + host + path (no query strings, no bodies). nodemailer `sendMail`/`verify` are faked too. Instead of nock / undici MockAgent: no dependency to install into the project, and it covers axios, SDKs and `fetch` alike.
- **(guarded) exit guard (P1):** `process.exit()` during startup is a logged no-op; uncaught exceptions / rejections are logged instead of killing the server.
- **Listen log:** every `server.listen` port is logged, so the runner knows what to probe.
- **(harness) app capture:** every Express app is recorded via `express.application.init` (works for `require`, ES-module `import` and re-exports alike).

**3. Fallback ladder** (`boot.ts`). Each tier starts the app (`setsid`, own process group), then `shim/probe.cjs` waits up to 45 s for an HTTP answer on a logged port (any status counts; common ports are tried after 10 s), or the process exiting.

| Tier           | Start                                                                                                                                                                                                                   | Report label               |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| 1 Full boot    | entry file with `node` (TS: project's `tsx` / `ts-node`, else `npm start`), shim in boot mode                                                                                                                           | Verified                   |
| 2 Guarded boot | same + mock server + exit guard                                                                                                                                                                                         | Verified (mocked services) |
| 3 Harness      | `shim/harness.cjs` loads the entry (CJS or ESM); serves the captured app with the most routes, or, if none, imports each router file and mounts it at its prefix (route's full path minus the path written in the file) | Verified in harness        |
| 4 Static only  | nothing answered; the reason is the crash line of the Tier 1 log                                                                                                                                                        | Not executed (reason)      |

Harness mode uses the sandbox MongoDB and a real HTTP server instead of mongodb-memory-server + Supertest: mongodb-memory-server would download a `mongod` binary (no internet in the sandbox), and an HTTP server lets the same API tester (Phase 8) call every tier the same way.

**4. Result** (`runtime/boot.json`, plus one log per tier in `logs/boot-tierN.log`): tier + label + reason, start plan, every attempt, **every non-real value** (`synthesised` with value, `runtime` with value, `evaluator` key only), mocked calls with counts, blocked exits, uncaught errors, Mongo redirects. Findings (module M3a): the tier (info → high), startup `process.exit` (low, engineering), stand-in values listed (info), mocked services (info, not penalised), Mongo redirect (info). Undocumented env vars are already reported by static analysis (engineering).

**Evaluator-supplied values:**

- `POST /evaluations` takes an optional `env` object (multipart: a JSON string field). `PUT /evaluations/:id/env` supplies or replaces them later.
- **Encrypted at rest:** AES-256-GCM (`ENV_ENCRYPTION_KEY`, 32 bytes base64) in `Submission.envSealed`; only key names (`envKeys`) are shown. Without the key the API refuses values (503).
- **Run time only:** the worker decrypts right before the boot and writes them into the sandbox's private env file. Every stored log has the values replaced with `[KEY]`; the result lists them as `source: evaluator` without a value. Logger redacts `env` fields. They never go into the manifest or evidence, which is what the AI layer reads.
- **Re-run only stages 4–5:** `PUT …/env` creates a new evaluation (`rerunOf`) that copies the ingest, static-analysis and setup statuses, findings (M1–M3) and the manifest/setup artefacts, then starts at `runtime`. The original's installed volume is gone by then, so the runtime stage re-installs the same way into the new evaluation's volume first.

**Worker:** `apps/worker/src/runtime.ts`; always completes (Tier 4 is a result, not an error).

## Benchmark (exit gate)

Run: `npm run bench:boot -- --concurrency 2` (gVisor `runsc`, no internet in the sandbox, no `.env` for any repo). Same 65 repos as Phase 5. Result file: `benchmark/results/boot-2026-11-07T11-30-32-021Z.json`.

**Reached Tier 1–3: 50/65 (76.9%) — gate ≥ 70% passed.** Of the 62 that installed: 50/62 (80.6%).

| Outcome                           | Repos |
| --------------------------------- | ----- |
| Tier 1 Verified                   | 43    |
| Tier 2 Verified (mocked services) | 2     |
| Tier 3 Verified in harness        | 5     |
| Tier 4 Not executed               | 12    |
| Install failed (Phase 5)          | 3     |

Time per repo (install + boot): p50 64 s, max 603 s.

Tier 4 causes (from each repo's crash line):

- Exited with code 1 and no error message before listening, and the harness found nothing to serve: 7 (two are turborepo templates)
- Exited with code 0 at startup: 1
- `import` in a CommonJS package (SyntaxError): 1
- Import path differs in case from the file name (works on Windows/macOS, not Linux): 1
- `@prisma/client` not generated: 1
- Needs Node 22's built-in WebSocket: 1

Possible later improvements: run the workspace's `build` script before booting monorepos; run `prisma generate` when a Prisma schema is present; log the last lines of stderr when a process exits silently.
