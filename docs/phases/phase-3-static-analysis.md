# Phase 3: M2 Static analysis (deterministic)

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN).
Tick each box when it's done. Don't start Phase 4 until the exit gate passes.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## 3.1 Parsing

- [x] **P0** Parse all JS/TS (Babel / TS compiler / ts-morph) into ASTs
- [x] **P0** File-level import graph

## 3.2 Extraction

- [x] **P0** Express routes: method, path, middleware chain, handler file + line
- [x] **P0** Resolve mounted routers `app.use(prefix, router)` into full paths
- [x] **P0** Mongoose schemas: models, fields, types, validators, refs
- [x] **P0** React Router routes, pages, components
- [x] **P0** Frontend API calls (fetch / axios) mapped to backend routes
- [x] **P0** Env var discovery: `process.env.X`, destructuring, config files, `dotenv`, `.env.example`, README

## 3.3 Quality and security tools

- [x] **P0** ESLint with fixed CodeLens ruleset
- [x] **P0** Complexity, file/function size metrics, duplication (jscpd) — _same method as jscpd, built in (see notes)_
- [x] **P0** `npm audit`
- [x] **P0** Secret scanning (gitleaks) + hard-coded credentials — _gitleaks-style rules, built in_
- [x] **P0** Missing auth middleware on write routes
- [x] **P0** NoSQL-injection-prone patterns, CORS `*` (Semgrep JS rules) — _AST rules, built in_
- [ ] **P1** Test detection: framework, test count, run if present, record pass/fail — _framework + test count done; running them needs an install inside the sandbox (Phase 5)_
- [x] **P1** README quality: setup steps, env vars documented

---

## Exit gate 3

- [x] Static report available in ≤ 3 minutes on the benchmark
- [x] Route extraction matches a hand-checked sample of 20 repos

---

## Build notes

- **One parse, many checks.** Every JS/TS file under the project root is parsed once with Babel (error-tolerant, JSX + TypeScript). All extractors share those ASTs and a module index that resolves `import`, `require`, `module.exports`, `exports.x`, re-exports and destructured requires across files.
- **Nothing from the project runs.**
  - **ESLint** uses a fixed CodeLens ruleset. The project's own `eslint.config.js`, plugins and `eslint-disable` comments are never loaded (a unit test plants a config that throws, to prove it).
  - **`npm audit`** only reads `package-lock.json` (`--package-lock-only`), with scripts off and the registry pinned to npmjs.org so a project's `.npmrc` can't redirect it.
- **Routes:**
  - **What's found:** apps (`express()`), routers (`express.Router()`, `Router()`) and route functions (`module.exports = (app) => { app.get(...) }`, called as `require('./routes')(app)`).
  - **Mounts:** `x.use(prefix, mw..., router)` is followed across files, including apps and routers imported from another file (e.g. socket.io setups).
  - **Paths and middleware:** full paths are computed from every app. Middleware chains include app-wide, router-level (`router.use(auth)`), mount-level and route-level middleware, in the order Express runs them. Path-scoped middleware (`app.use('/admin', protect)`) only applies under its path.
  - **Handlers:** each one is resolved to where it's defined (e.g. `controllers/user.js:42`), looking through wrappers like `asyncHandler(fn)`.
  - **Leftovers:** routers that are never mounted keep their routes, flagged `mounted: false`. `use('/x', thing)` targets that can't be resolved are listed in the report.
- **Models:**
  - **What's found:** `mongoose.model(name, schema)` with inline or variable schemas (including imported ones), nested fields (`address.city`), arrays (`Array<ObjectId>`) and refs.
  - **Validators recorded:** `required` (including `[true, 'msg']`), `unique`, `enum`, `min`/`max`, `match`, `validate` and so on. `timestamps: true` adds `createdAt`/`updatedAt`.
- **Pages:** JSX `<Route>` (v5 `component`, v6 `element`, nested and index routes) and object configs (`createBrowserRouter`, `useRoutes`). The page component is the innermost component in `element={<Guard><Page/></Guard>}`, and its file is resolved, including `lazy(() => import(...))`.
- **API calls:**
  - **What's found:** `fetch`, `axios.<method>`, `axios({...})`, and `axios.create()` instances, including ones exported from an `api.js` and imported elsewhere.
  - **URL handling:** URLs become patterns such as `/api/posts/:param`. Unknown base URLs (env vars) are dropped and marked `partial`.
  - **Matching:** each call is matched to a backend route, exact first, then by path tail for partial URLs. Unmatched calls keep `routeId: null` (the "called but missing in the backend" signal for Phase 8).
- **Env vars:** `process.env.X`, `process.env['X']`, destructuring, and `import.meta.env.X`, plus keys in `.env.example`/`.env.sample` and README mentions. The type is inferred from the name and usage (e.g. wrapped in `Number()`, compared to `'true'`). Scope is backend, frontend or both. Values are never read.
- **Security** (built-in equivalents of gitleaks and Semgrep; the real binaries can be swapped in later inside the sandbox image):
  - **Secrets:** AWS, GitHub, Stripe, Google, Slack, SendGrid, OpenAI, private keys, Mongo URIs with passwords, generic `password = '...'` assignments, and committed `.env` files. Values are always redacted (`sk_l…(32 chars)`).
  - **Code patterns:** hard-coded JWT secrets, queries built from `req.body`/`req.query` (not flagged when `express-mongo-sanitize` is used), `$where`, and CORS `*` (high when combined with credentials).
  - **Auth gaps:** write routes (POST/PUT/PATCH/DELETE) with no auth-looking middleware, excluding public paths like `/login` and `/register`.
- **Metrics:** cyclomatic complexity and length per function, file size, and copy-paste detection. Duplication uses jscpd's method, a rolling hash over normalised token windows (70 tokens), so renamed variables still count. All of this is `code_quality`, which isn't scored (PRD).
- **Engineering signals:** no README, README without install/run steps, env vars missing from `.env.example`/README, no `.env.example`, and no tests.
- **Findings:** every finding cites evidence by stable ID (file + line, or tool output). They're saved to S3 (`static/findings.json`, `static/evidence.json`) and to the Postgres `Finding` table, replaced on re-run.
- **Stage outputs:** the enriched manifest, `static/report.json` (counts, metrics, timings, ESLint and audit summaries, README and test info), the import graph, function metrics (`ast-index/functions.json`), clones, and ESLint and audit outputs.
- **Re-fetching source (Phase 2 to-do, done):** if the work folder is gone, e.g. after a retry on another worker, the stage re-clones the exact commit ingest recorded, or re-extracts the stored zip.
- **Fixes found by testing:**
  - Routers could be imported from another file but still treated as local only.
  - Express files that also render React (SSR) were classed as frontend code.
  - `(req, res, next)` middleware was mistaken for a route function.
  - `import.meta.env` wasn't recognised.
  - My `/:id?` handling cut paths at the `?`.

## Benchmark (exit gate)

`npm run bench:static` runs detection + static analysis on all 65 supported repos and compares routes with `benchmark/routes/<id>.json` for the 20 hand-checked ones.

| Check                                                | Result                                               | Gate    |
| ---------------------------------------------------- | ---------------------------------------------------- | ------- |
| Time per repo, with ESLint + npm audit (3 at a time) | p50 4.2 s, p95 16.7 s, **max 39.5 s**                | ≤ 3 min |
| Time per repo, without npm audit                     | p50 0.8 s, max 7.7 s                                 | —       |
| Route extraction, 20 hand-checked repos (250 routes) | **100% precision, 100% recall**                      | match   |
| npm audit                                            | ran on 47 repos; 18 skipped (no `package-lock.json`) | —       |

**How the 20 were checked:** for each repo I listed the route-related lines from the backend source and worked out the full paths by hand, without looking at the extractor's output. The sample covers tutorials and student projects, CommonJS and ESM, TypeScript, `router.route()` chains, multi-line routes, routers with absolute paths mounted at `/`, apps created in one file and used in another, and SSR.

**History, for honesty:**

- **First run:** 96.4% precision / 96.8% recall.
- **My labelling mistakes:** 2 repos. My route listing had filtered out lines containing `res.send` and `/admin/`, so I under-counted; corrected after checking the source.
- **Extractor fixes:** 2 general ones (imported apps/routers, SSR files).
- **Second run:** 100% / 100%.

A person should spot-check a few of the route lists.

## Status

| Check                                                                                                                 | State                            |
| --------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Lint, format, type-check, web build                                                                                   | Passing                          |
| Unit tests (87, of which 61 in analyzers)                                                                             | Passing                          |
| Integration tests (21): real static stage end to end, findings in Postgres, re-fetch after the work folder is deleted | Passing                          |
| Detection benchmark (Phase 2)                                                                                         | Still 91/91, 0 crashes           |
| Static benchmark                                                                                                      | All 65 repos analysed, no errors |
