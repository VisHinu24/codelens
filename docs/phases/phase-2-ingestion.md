# Phase 2: M1 Ingestion and project detection

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN).
Tick each box when it's done. Don't start Phase 3 until the exit gate passes.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Clone by URL (+ optional branch/commit); extract zip
- [x] **P0** Reject repos > 200 MB or > 20,000 files
- [x] **P0** Detect layout (split folders / root server + nested client / workspaces / single package)
- [x] **P0** Detect package manager (npm, yarn classic, yarn berry, pnpm)
- [x] **P0** Detect Node version (`engines`, `.nvmrc`, lockfile age) → 16 / 18 / 20 / 22
- [x] **P0** Detect frontend tool (CRA / Vite / Webpack), JS vs TS
- [x] **P0** Detect backend entry file and Mongo usage (Mongoose / native driver)
- [x] **P0** Flag unsupported stacks early with a clear reason (Next.js, NestJS, GraphQL-first, RN, etc.)
- [x] **P0** Emit `ProjectManifest` JSON
- [x] **P1** Git history signals: commit count, authors, time spread, last-minute bulk commits

---

## Exit gate 2

- [x] Layout detection is correct on ≥ 95% of the labelled benchmark
- [x] Unsupported repos get a reason, not a crash

---

## Build notes

- **Ingest runs on the worker host but never executes project code.** It only reads files. Running anything happens in the sandbox (Phase 4+).
- **Hardened git** (`packages/analyzers/src/ingest/git.ts`). The clone ignores the host's git config and saved credentials, so there are no login pop-ups and no access to private repos through the host account. Symlinks are checked out as plain files, and submodules, LFS and the `file://`/`ext::` transports are disabled. Arguments are passed as an array after `--`, never through a shell.
- **Limits are checked before files hit the disk.** File count comes from `git ls-tree` before checkout. Checkout skips `node_modules`. Size is measured while loading the tree. Committed `node_modules` doesn't count towards the limits, but is recorded as a note.
- **Safe zip extraction.** It blocks path escapes ("zip slip"), drops symlinks, refuses encrypted entries, checks real unzipped sizes (which defeats zip bombs) and caps the entry count. A single wrapping folder (`shop-main/`) becomes the project root.
- **Submission problems don't retry.** Repo not found or private, too big, unsafe zip and the like become BullMQ `UnrecoverableError`s. They fail on the first attempt with a plain message. Network hiccups still retry.
- **Unsupported stacks stop the run early.** Ingest completes and saves the manifest, then every later stage is marked skipped with the reason (e.g. "Project is not supported in V1: Next.js app"). The evaluation ends as `completed`, not as a crash.
- **Unsupported rules:** no `package.json`; Next.js, NestJS, React Native/Expo, Gatsby/Remix; GraphQL servers; Vue/Angular/Svelte instead of React; Fastify/Koa/hapi instead of Express; SQL without MongoDB; more than one Express backend; no React frontend; no Express backend.
- **Detection order:**
  - **Package manager:** Corepack `packageManager` field → lockfile (project root, then backend, then frontend) → npm.
  - **Node version:** `.nvmrc`/`.node-version` → `engines.node` → lockfile or commit age → 20. Open-ended ranges like `>=14` use the age hint. Versions outside 16–22 are clamped, with a note.
  - **Backend entry:** start/dev scripts (follows `npm run`, `cd`, `concurrently`, and maps `dist/*.js` back to `src/*.ts`) → `main` → conventional names, preferring one that calls `listen()`.
- **Root `package.json` that only orchestrates** (e.g. `concurrently` plus a copy of express) isn't counted as a second backend when its entry lives inside a nested backend folder.
- **Packages in hidden folders** (`.archive/`, `.github/`) are ignored.
- **File names invalid on Windows** (e.g. `eslintrc.yml ` with a trailing space) make `git checkout` fail on Windows hosts. CodeLens then writes the files itself with `git cat-file`, skipping those names, applying the same path checks, and adding a note. Production workers are Linux, so this mainly helps dev machines.
- **Git signals (P1)** cover commit count, authors (names only, no emails), first/last commit, span, insertions excluding lockfiles and `node_modules`, biggest-commit share, last-24-hours share, and flags (`single_commit`, `bulk_commit`, `last_minute`). They're informational and not scored.
- **Manifest additions:** `rootDir`, `stats`, `git`, `notes`, `packageManager.source`, `node.requested`. `backend.entryFile` can be null.
- **Work folders** live under `WORK_DIR` (default: OS temp) and are deleted when an evaluation finishes. **To do in Phase 3:** stages that read the files must re-fetch them (from the pinned commit or the stored zip) when the folder is missing, e.g. after a retry on another worker. Today only ingest uses the files.

## Benchmark

91 real repos from GitHub search, labelled by hand from their file tree and `package.json` files: 32 split folders, 16 root server + nested client, 14 workspaces, 3 single package and 26 unsupported. All are pinned to a commit. Run `npm run bench:detect`.

| Run                                                          | Layout correct   | Package manager | Crashes |
| ------------------------------------------------------------ | ---------------- | --------------- | ------- |
| First run                                                    | 89/91 (97.8%)    | 88/91           | 1       |
| After two general fixes (hidden folders, Windows file names) | **91/91 (100%)** | 89/91 (97.8%)   | **0**   |

The 2 package-manager misses are repos with conflicting lockfiles (e.g. a stray `pnpm-lock.yaml` next to `package-lock.json`). The detector's tie-break (pnpm > yarn > npm) differs from the README there; that's a real ambiguity, not a bug.

**Caveat:** I labelled these repos, so a person should spot-check the labels.

## Status

| Check                                                                                                                         | State                  |
| ----------------------------------------------------------------------------------------------------------------------------- | ---------------------- |
| Lint, format, type-check                                                                                                      | Passing                |
| Unit tests (69): every layout, PM, Node rule, entry lookup, unsupported stack, zip attacks, git signals                       | Passing                |
| Integration tests (19): MERN zip, Next.js zip (stops early), malicious zip (fails, no retry), real GitHub clone, missing repo | Passing                |
| Benchmark detection                                                                                                           | 100% layout, 0 crashes |
