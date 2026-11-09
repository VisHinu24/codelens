# Phase 8: M5 API testing

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), section M5.
Builds on Phase 7: the API tests run in the same sandbox, against the backend Phase 7 left running (no second boot). Tick each box when it's done. Don't start Phase 9 until the exit gate passes.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Per route: generate a valid payload from the schema / handler body usage
- [x] **P0** 2–3 negative cases per route (missing field, wrong type, no auth)
- [x] **P0** Auth flow discovery: find register/login, create a test user, reuse the token
- [x] **P0** Record status, latency, response shape, server errors per endpoint → `api-traces.jsonl`
- [x] **P0** Flag: 500s, unhandled rejections, protected routes reachable without a token, passwords in responses, no input validation
- [x] **P1** Frontend calls a missing backend route (and vice versa)

---

## Exit gate 8

- [x] **Every extracted route has a result** (pass / fail / not executed + reason) with request/response evidence — **passed: 65/65 repos** (run 2, 2026-11-09)

**What counts:** for every benchmark repo, the results list exactly the routes static analysis extracted. Every route that ran (pass or fail) cites at least one stored request with its response; every route that didn't run has a reason. Repos that didn't install, or whose backend never started, still get a result per route ("not executed" + why).

---

## How it works (`packages/runtime`)

`runProject` (Phase 7) runs `runVerification` and then, in the same sandbox, `runApiTests` (`api-test.ts`). The backend is the one Phase 7 started (Tier 1, 2 or 3).

**1. Plan** (`api-plan.ts`, no sandbox needed). For each route in the manifest:

| What                 | How                                                                                                                                                      |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Handler code         | The handler function, from its line to its closing brace                                                                                                 |
| Body fields          | `const { a, b } = req.body`, `req.body.a`, `req.body['a']`; `body('email')` / `check('email')` validators on the route line                              |
| Required fields      | Model `required`, or the handler's own check (`if (!name ...)`). For PUT / PATCH only the handler's own check counts (updates are partial)               |
| Whole body passed on | `Model.create(req.body)`, `new Model(req.body)`, `...req.body`: the model's fields are used                                                              |
| Model                | The one the handler creates or updates (`Product.create`, `new Product(`), else one it mentions, else the path (`/api/products` → `Product`)             |
| Query / path params  | `req.query.x`; `:id`-style params are filled with real ids at run time                                                                                   |
| Protected            | An auth-like middleware guards it (`protect`, `auth`, `verifyToken`, `isAuthenticated`, `passport.authenticate`…; not `express.json`, `cors`, `multer`…) |
| Admin                | A role middleware (`admin`, `authorize`, `checkRole`…)                                                                                                   |
| Role                 | register (`/register`, `/signup`, `registerUser`…), login (`/login`, `/signin`, `loginUser`…), logout                                                    |
| Not callable         | Router never mounted, or a regex path: listed as not executed with that reason                                                                           |

Enum values are now part of the extracted model fields (`enum: ['books', 'games']`), so payloads pick a valid value.

**Order:** register → login → reads and creates → reads by id → updates → deletes → logout. A record created by a POST is reused by later routes of the same model.

**Cases per route** (valid + up to 3 negatives, where they apply):

| Case             | Sent                                                                    | Expected                |
| ---------------- | ----------------------------------------------------------------------- | ----------------------- |
| `valid`          | Built payload, the test user's token                                    | 2xx / 3xx               |
| `no_auth`        | Protected route, no token or cookie                                     | 401 / 403 (any 4xx/3xx) |
| `missing_field`  | A required field left out                                               | 4xx                     |
| `wrong_type`     | `{ "$ne": null }` for a string, `"codelens-not-a-number"` for a number… | 4xx                     |
| `bad_id`         | `codelens-invalid-id` as the `:id`                                      | 4xx                     |
| `wrong_password` | Login only                                                              | 4xx                     |
| `duplicate`      | Register only: the same account again                                   | 4xx                     |

**2. Runner** (`shim/api-runner.cjs`, runs inside the sandbox next to the backend):

- **Database snapshot:** up to 3 documents per collection. Phase 7 seeded them from the real schemas, so they hold valid values (enums, refs, min/max). Payloads start from a seeded document of the route's model, then the handler's fields are filled by name (`email`, `password`, `price`, `phone`, `url`…). Unique fields get fresh values.
- **Auth flow:** register a test user (`codelens.api.<nonce>@example.com`), then promote it in the database if the user model has an admin flag (`isAdmin: true`, `role: 'admin'`) so admin routes can run too, then log in. The token is found in the body (`token`, `accessToken`, `jwt`…, or any JWT) or in `Set-Cookie`. It's sent as `Authorization: Bearer`, `x-auth-token` and cookies.
- **Per request (one line of `api-traces.jsonl`):**
  - **Request:** method, URL, headers (token redacted), body.
  - **Response:** status, latency, content type, size, shape (types only, 3 levels), first 1.5 KB of the body, password fields found.
  - **Server log:** what the server logged meanwhile (error lines, and uncaught exceptions / unhandled rejections from the shim).

**3. Crashes.** An async handler without `try/catch` crashes Node 15+ on its first rejection. When the server dies on a request, the runner stops, the backend is restarted with the same command (up to 3 times; the crash log is kept as `<log>.<n>`), and testing carries on after that route. The route that killed it fails with a `crash` issue.

**4. Judging** (`judgeRoute`). Each route gets one status:

| Status       | When                                                                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| pass         | The valid request got 2xx / 3xx and nothing serious was found                                                                                                                                                                                                  |
| fail         | The valid request failed (5xx, no answer, crash, or 4xx: "rejected the generated request"), or a serious issue (below) on any case                                                                                                                             |
| not executed | With the reason: backend not running, router not mounted, regex path, needs a login that didn't work, no matching record (404), route not registered at runtime (Express "Cannot GET": e.g. only in production), not reached (time budget or repeated crashes) |

**Issues:**

| Issue                    | From                                                                                                                                                                 | Severity                           |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `login_bypass`           | Login with `{ "$ne": null }` as the email returned a token (NoSQL injection)                                                                                         | critical                           |
| `accepts_wrong_password` | Login with a wrong password returned a token                                                                                                                         | critical                           |
| `unprotected`            | Protected route answered 2xx without a token                                                                                                                         | high                               |
| `password_leak`          | A `password` / hash field, a bcrypt hash or the test password in a response                                                                                          | high                               |
| `crash`                  | The request killed the server                                                                                                                                        | high                               |
| `server_error`           | 5xx, **or a 2xx whose body is an error** (`{message, stack}`, a Mongoose cast / validation error): an error handler that copies `res.statusCode` sends errors as 200 | medium (high on the valid request) |
| `unhandled_rejection`    | Uncaught exception / unhandled rejection logged during the request                                                                                                   | medium                             |
| `duplicate_account`      | Registering the same email twice worked                                                                                                                              | medium                             |
| `no_validation`          | A missing field, wrong type or malformed id was accepted (2xx)                                                                                                       | low                                |
| `stack_trace`            | The response contains a server stack trace                                                                                                                           | low                                |

**5. Findings** (`api-findings.ts`, module **M5**). Each one cites the requests (`api_trace` evidence: one line of `api-traces.jsonl`) or the handler code:

| Finding                                                                                               | Severity                                                 |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| API tests: X of Y routes passed                                                                       | info (medium if more failed than passed, or nothing ran) |
| Auth flow works / no working login (protected routes untested)                                        | info / medium                                            |
| One per route and serious issue (login bypass, unprotected, password, crash, server error, unhandled) | as above                                                 |
| Grouped: no input validation, stack traces, duplicate accounts                                        | low / medium                                             |
| Valid requests rejected (may be the project, may be the generated payload)                            | low                                                      |
| Routes not executed, grouped by reason                                                                | info                                                     |
| **P1** Frontend calls a route the backend doesn't have (one per call, from the static API-call map)   | medium                                                   |
| **P1** Backend routes the frontend never calls                                                        | info                                                     |

**Worker:** the runtime stage stores `api-traces.jsonl` and `api/result.json`. The `api_test` stage (`apps/worker/src/api-test.ts`) turns them into M5 findings. If the runtime stage produced no API results (no backend, install failed, backend never up), it still lists every route as not executed with the runtime's reason. A route list that is empty skips the stage.

**Phase 7 benchmark:** `bench:runtime` passes `api: false`, so its numbers stay comparable.

## Benchmark (exit gate)

Run: `npm run bench:api -- --concurrency 2` (gVisor `runsc`, no internet in the sandbox, no `.env`). Same 65 repos as Phases 5–7. Traces per repo: `benchmark/workdir/api-traces/<id>.jsonl`.

Result file: `benchmark/results/api-2026-11-09T05-18-32-248Z.json`.

|                                               |                                                                                                                       |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Gate (every route has a result with evidence) | **65/65 repos**                                                                                                       |
| Routes                                        | 1527 — pass 261 (17.1%), fail 352 (23.1%), not executed 914 (59.9%)                                                   |
| Requests sent                                 | 3826                                                                                                                  |
| Repos tested live                             | 54/65 (the rest didn't install or the backend didn't start; their routes are listed as not executed with that reason) |
| Auth flow                                     | token obtained in 24/41 repos that have a register/login route                                                        |
| Server restarts after a crash                 | 22                                                                                                                    |
| Time per repo (install + run + API)           | p50 145 s, max 747 s                                                                                                  |

**Issues found:** server_error 298, stack_trace 171, no_validation 50, password_leak 35, crash 22, login_bypass 14, unprotected 5, accepts_wrong_password 1, duplicate_account 1.

**Why routes weren't executed (top reasons):**

| Reason                                                        | Routes |
| ------------------------------------------------------------- | ------ |
| Needs a logged-in user; logging in the test user returned 401 | 433    |
| Not registered at the extracted path                          | 139    |
| Needs a logged-in user; no register/login route found         | 58     |
| Needs a logged-in user; login returned 500                    | 54     |
| Router never mounted on the app                               | 41     |
| Dependencies could not be installed                           | 62     |
| Backend not running                                           | 33     |

The 433 "login returned 401" routes come from 5 repos where a test user can't be created through the API: 3 have no public sign-up (users are seeded by an admin — one ERP alone has 292 routes), and 2 have sign-up routes that fail (500, or registration itself requires an admin). These are app limits, not planner misses.

**Run 1 → run 2 fixes** (found by reading run 1's traces): class-method handlers located by name; register fallback (unprotected POST with password + email) and a login-label bug; token taken from any later 2xx; 2xx refusal bodies (`{error}`, `success:false`) count as refusals, not "unprotected"; password-leak check ignores validation messages; crashes after a response are blamed on the request that caused them.

**Known limits:**

- No public sign-up → protected routes aren't executed. A later phase could insert a test user straight into the database (hashing the password the way the app does).
- Routers mounted under an env-var prefix (e.g. `/${BASE_API_URL}`) aren't reachable, because CodeLens doesn't read `.env.example` values (Phase 6 design).
