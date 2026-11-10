# Phase 10: M6 AI project understanding

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN), section M6.
Builds on Phase 9's AI layer: the AI parts run through `@codelens/ai` (routing, cache, budget, evidence validator). Tick each box when it's done. Don't start Phase 11 until the checks below pass.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Architecture summary from manifest + import graph
- [x] **P0** Feature map: feature → React page → API route(s) → model(s), with runtime status
- [x] **P0** Diagrams: architecture (Mermaid), ER diagram from schemas, API table
- [ ] **P1** Ask-the-codebase chat (pgvector embeddings, file citations): **not built**, see "Not done"

---

## Checks (no exit gate is set for this phase; these are the ones used)

| Check                                                          | Result                                                                                                        |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Every route owned by exactly one feature                       | **1527/1527 routes**, 65/65 repos                                                                             |
| Every page in exactly one feature                              | **674/674 pages**, 65/65 repos                                                                                |
| Every model in the ER diagram                                  | **261/261 models**, 319 relations                                                                             |
| Mermaid diagrams parse in Mermaid 11                           | **122/122** (65 architecture, 57 ER)                                                                          |
| Pages linked to the routes they call (repos with API calls)    | 415/572 (73%)                                                                                                 |
| AI summary claims through the evidence validator; cost tracked | 5 repos: 33 claims kept, 0 rejected; 41/43 features named; $0.0077 (list price); rerun 10/10 calls from cache |
| Feature map saved to Postgres, replaced on re-run              | integration test passes                                                                                       |

`npm run bench:understanding` (offline, about a minute), `-- --only <id>` prints one repo's features and diagrams, `-- --live 5` adds the AI parts. The Mermaid check: the benchmark writes `benchmark/workdir/understanding/mermaid-check.html`, which parses every diagram with Mermaid itself; open it through a local server (`.claude/launch.json` has a `mermaid-check` entry: `python -m http.server`), then read `window.mermaidResult`.

---

## How it works (`packages/understanding`, stage `understanding`)

Everything that can be computed is computed (no AI); the AI only writes the summary text and the feature names, and both go through the evidence validator.

**1. Architecture facts** (`architecture.ts`). Every source file gets a layer:

| Side     | Layers                                                                                  | How                                                                                |
| -------- | --------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Frontend | pages, components, state (Redux, context, hooks), API client, other                     | the manifest's pages, components and API calls first, then folder names            |
| Backend  | server entry, routes, controllers, middleware, services, models, config / DB, utilities | the manifest's entry file, route, handler and model files first, then folder names |
| Tests    | `__tests__/`, `tests/`, `*.test.*`, `*.spec.*`                                          |                                                                                    |

Frontend vs backend comes from the manifest's folders; when one sits inside the other (backend at the repo root, frontend in `frontend/`), the deeper folder wins. Then: imports between layers (counted from the import graph), the 10 most-imported modules, the data flow (pages → API calls → routes → models, with how many routes need auth), and plain observations that are true by construction ("Route handlers are written inside the route files; there is no separate controller layer", "12 of 30 routes are guarded by an authentication middleware", "There are no test files").

**2. Feature map** (`features.ts`):

1. **Routes → features.** Each route gets a resource key from its path: `/api/v1/products/:id` → `product`. Register / login / logout (from the API plan) and auth-like paths (`/auth`, `/login`, `/users/me`, ...) → `auth`. Every route is **owned** by exactly one feature.
2. **Pages → routes.** A page reaches its component file and the frontend files it imports (up to 4 levels, never into another page). A call in the page or a component it renders counts. A call in a shared module (Redux actions, an API service) counts only when a reached file uses the function the call sits in (`listProducts`), so importing one action doesn't pull in the whole file's API.
3. **Pages → features.** A page keeps its own feature (`/cart` is Cart, even if it calls product routes), joins the resource its path names (`/admin/userlist` → User), or, for a generic path (`/page/:n`, `/dashboard`), the resource it calls most. A feature lists the routes it owns plus the routes its pages call (`owned: false`).
4. **Models** from the routes' handlers (API plan) and the resource name. **Status** from the M5 API tests: `failed` if any of its routes failed, `worked` if some passed and none failed, `not_tested` otherwise (also when the API tests didn't run).

**3. Diagrams** (`diagrams.ts`), generated from the facts, with every name reduced to safe characters so odd file or field names can't break Mermaid:

| Diagram      | Content                                                                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture | `flowchart LR`: a box per side, a node per layer (with file count), import counts between layers, API calls from frontend to backend, models → MongoDB         |
| ER           | `erDiagram`: each model with its fields (type, `PK` id, `FK` for refs, `UK` unique, "required"), `ref` links (one-to-many, or many-to-many for arrays of refs) |
| API table    | one row per route (owned routes only): method, path, auth, handler `file:line`, model, feature, status and why                                                 |

**4. AI parts** (`understand.ts`, prompts in `packages/ai/src/prompts.ts`):

| Part                 | Prompt                 | Model (Groq) | Input                                                       | Checked by                                                                  |
| -------------------- | ---------------------- | ------------ | ----------------------------------------------------------- | --------------------------------------------------------------------------- |
| Architecture summary | `architecture_summary` | gpt-oss-120b | the architecture facts + as much of the code digest as fits | the evidence validator: every claim must cite real files / lines / evidence |
| Feature names        | `feature_names`        | gpt-oss-120b | one line per feature: id, pages, routes, models (chunked)   | known feature id only, name 2–60 characters, no duplicates                  |

If the AI is off (no provider) or a call fails, the stage still completes with every computed part; the summary and naming say `skipped` or `failed` with the reason, and features keep their derived names ("Product", "Authentication").

**Stage `understanding` (worker)**: reads the manifest, import graph, functions, all earlier evidence, the API plan (models per route) and the M5 results; runs the above; saves `ai/understanding.json`, `ai/architecture.mmd`, `ai/er.mmd`, `ai/api-table.md` and `ai/understanding-usage.json` (tokens and cost); writes the feature map to Postgres (`Feature` rows, each with the `Endpoint` rows it owns; replaced on re-run, via the new `ctx.saveFeatureMap`). The AI cache key uses the commit SHA, or a hash of all file contents for zip uploads.

---

## Live run (2026-11-10, Groq `openai/gpt-oss-120b`, reasoning effort low)

| Repo                               | Calls | Input tokens | Output tokens | List-price cost | Summary claims kept | Features named |
| ---------------------------------- | ----- | ------------ | ------------- | --------------- | ------------------- | -------------- |
| hashnode-mern-starter              | 2     | 4,373        | 1,303         | $0.00144        | 8                   | 1/2            |
| adrianhajdin-project-mern-memories | 2     | 2,429        | 1,558         | $0.00130        | 5                   | 1/1            |
| bradtraversy-proshop-mern          | 2     | 4,830        | 1,281         | $0.00149        | 6                   | 14/14          |
| mohamedsamara-mern-ecommerce       | 2     | 5,420        | 1,561         | $0.00175        | 7                   | 17/17          |
| bradtraversy-devconnector-2-0      | 2     | 4,921        | 1,625         | $0.00171        | 7                   | 8/9            |
| **Total**                          | 10    | 21,973       | 7,328         | **$0.00769**    | 33 (0 rejected)     | 41/43          |

About $0.0015 per evaluation for M6 at list price ($0 on Groq's free tier). Running it again made no calls: all 10 answers came from the commit-keyed cache. The two unnamed features were left out by the model (the prompt says to leave a feature out rather than guess); they keep their derived names.

What the AI wrote, for example (proshop): "All route definitions delegate request handling to functions exported from separate controller files, keeping routing logic thin." / "Sixteen of the twenty-five routes are protected by the authMiddleware, which checks JWT tokens and optionally enforces admin rights." Feature names: Product management, Order processing, User administration, User authentication, PayPal config, File upload, User profile & orders.

**Found by the live run, fixed:** the model sometimes writes `"line": null` for a reference without a line. The Phase 9 validator rejected that as malformed (one true claim was lost); it now reads `null` as "no line". The Phase 9 gate still passes (4607/4607 fabricated blocked).

---

## Known limits

- **Pages are linked only through API calls static analysis finds.** 18 of the 65 repos have none it recognises: RTK Query (`builder.query({ query: () => ({ url }) })`) and axios instances with path constants (`axiosInstance.get(API_PATHS.TASKS.GET_ALL)`). Their pages still get features (from their paths), but no routes. Fixing it belongs in the Phase 3 API-call extractor.
- **Feature grouping is by resource name.** A feature spread over differently named resources (`/api/cart` and `/api/checkout`) shows as two features; the AI only names features, it doesn't merge them.
- The validator checks that AI citations exist, not that they are the most relevant ones (as in Phase 9).

## Not done

- **P1 ask-the-codebase chat.** Needs an embedding model: Groq has none, so it needs either a local one (Ollama `nomic-embed-text`) or a paid provider, plus a pgvector table, an API route and a UI. Left for a later phase.
