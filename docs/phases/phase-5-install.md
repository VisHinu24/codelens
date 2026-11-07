# Phase 5: M3 Install and setup

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN).
Tick each box when it's done. Don't start Phase 6 until the exit gate passes.

Legend: **P0** must ship · **P1** should ship · **P2** stretch

---

## Checklist

- [x] **P0** Install with detected package manager
- [x] **P0** Escalation ladder: lockfile install → plain install → `--legacy-peer-deps` → alternative Node version
- [x] **P0** Capture install logs + which rung succeeded
- [ ] **P1** AI setup agent: reads failure logs, proposes a bounded fix (missing script, wrong start command, missing dep) — _hook built and limited to safe install commands; the AI model plugs in with Phase 9_
- [x] **P1** Every AI fix logged and counted against setup score — _recorded in `fixes` and as a finding ("counts against the setup score")_

---

## Exit gate 5

- [x] Install succeeds on ≥ 85% of benchmark repos — _61/65 = 93.8% (results below)_

---

## How it works (`packages/setup`)

**1. Plan** (`planInstall`):

- **Workspaces and single packages:** install once at the root.
- **Split layouts:** install each package folder (root first, if it has its own dependencies, then backend, then frontend).
- **Package manager:** each folder uses the one its own lockfile shows (npm / yarn classic / yarn berry / pnpm).

**2. Ladder**, per folder, inside a fresh gVisor sandbox:

| Rung                     | npm                                        | yarn classic             | yarn berry         | pnpm                                    |
| ------------------------ | ------------------------------------------ | ------------------------ | ------------------ | --------------------------------------- |
| lockfile (if one exists) | `npm ci`                                   | `yarn --frozen-lockfile` | `yarn --immutable` | `pnpm --frozen-lockfile`                |
| plain                    | `npm install`                              | `yarn install`           | `yarn install`     | `pnpm install --no-frozen-lockfile`     |
| relaxed peers            | `npm install --legacy-peer-deps`           | `yarn --ignore-engines`  | —                  | `pnpm … strict-peer-dependencies=false` |
| another Node version     | plain + relaxed, on up to 2 other versions |                          |                    |                                         |

**3. Stopping early** (saves time and keeps the report honest):

- **Next rung can't help:** a missing package, a blocked download (git dependency or script download), bad `package.json`, out of memory, or timeout ends the ladder for that folder. A lockfile-rung failure always gets one plain retry.
- **Node version can't help:** other Node versions are only tried when the failure is one Node could fix (engine mismatch, native build, install script, unknown).
- **Which Node version:** the one the failure log says is required (npm `Required: {"node":"16.x"}`, yarn/pnpm `Expected version …`), then `engines.node` in `package.json`, then the nearest version (older first).

**4. Result:**

- **Per folder:** whether it installed, which rung worked, and the failure category.
- **Per attempt:** command, exit code, duration and full log (stored in S3, `logs/install-NN.log`).
- **Watcher summary:** what install scripts tried to do.
- **Kept volume:** the installed volume (`node_modules`) of the best attempt is kept for Phase 7 and deleted when the evaluation finishes.

**Failure categories** (plain-language text in the report):

| Category                                    | Meaning                                                                                         |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `lockfile_out_of_sync`                      | Lockfile doesn't match `package.json`                                                           |
| `peer_dependency_conflict`                  | Two dependencies need incompatible versions of a shared package                                 |
| `engine_mismatch`                           | Needs a different Node version                                                                  |
| `package_not_found`                         | A dependency or version doesn't exist on npm                                                    |
| `network_blocked`                           | Needed something outside the npm registry (a git dependency or a download in an install script) |
| `native_build_failed`                       | A native module failed to compile                                                               |
| `invalid_package_json`                      | `package.json` isn't valid JSON                                                                 |
| `script_failed`                             | A package's install script failed                                                               |
| `out_of_memory`, `timeout`, `sandbox_limit` | Hit a sandbox limit                                                                             |

**Findings (module M3)**, each citing the relevant lines of a stored install log:

- **Runnability:** install failed (high), needed relaxed peer deps (low), needed another Node version (low), setup fix applied (low).
- **Engineering:** lockfile out of date (low), no lockfile (low).
- **Security:** an install script reached another host (high), wrote outside the project (medium), or ran a download tool (medium).

**Install environment:**

- **Skipped downloads:** browser and binary downloads that would fail without internet anyway and aren't needed to evaluate an API (`PUPPETEER_SKIP_DOWNLOAD`, `CYPRESS_INSTALL_BINARY=0`, `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD`, `HUSKY=0`).
- **Non-interactive:** `CI=true`.
- **Dev dependencies included:** `NODE_ENV=development`.

**P1 AI setup agent:**

- **Hook ready:** `runInstall({ fixer })` asks a fixer for one bounded fix after the ladder fails.
- **Safety check:** only plain package-manager install commands are accepted; anything else is refused and recorded.
- **Recorded:** applied fixes go in `result.fixes` and become a finding that counts against the setup score.
- **Model:** the fixer itself (an LLM call) comes with the AI layer in Phase 9.

**Worker:**

- **Setup stage:** `apps/worker/src/setup.ts`. If the install fails the stage still completes, so the report explains why.
- **One sandbox at a time:** `SANDBOX_MAX_CONCURRENT` (default 1) caps concurrent sandboxes per worker.
- **Clean retries:** a retried stage removes the previous attempt's sandbox resources first.

## Build notes

- **Ladder tests** (`tests/sandbox/install.test.ts`, real installs in gVisor) cover a clean lockfile, a stale lockfile, a peer conflict, a git dependency and the wrong Node version. All 5 pass.
- **Bugs those tests found:**
  - Alternative Node versions came from `.nvmrc`, not from what the project actually requires. They're now read from the failure log and `engines`.
  - npm's git-dependency error (`git … ls-remote ssh://…`, `ssh: not found`) wasn't recognised as blocked network, so the ladder wasted time on other Node versions.
- **Fixing WSL's internet:** WSL2 Ubuntu lost internet (NAT broken on Windows' side; restarting WSL didn't help). A Windows restart fixed it. If it happens again, try `networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`.

## Benchmark (exit gate)

**Run 1 (2026-11-07): 51/65 = 78.5% — below the gate.** No connection drops during the run.
Rungs that worked (per folder): lockfile 83, plain 15, legacy peer deps 3, other Node 2.

The 14 failures were mostly our sandbox setup, not the projects. Fixes since run 1:

- **Corepack (5 repos):** `COREPACK_NPM_REGISTRY` ended in `/`, so corepack asked the proxy for `//pnpm/…` and got 404. Trailing slash removed.
- **yarn.lock hosts (6 repos):** yarn classic downloads from the URLs in `yarn.lock` (registry.yarnpkg.com), ignoring the registry setting. The sandbox copy of `yarn.lock` is now rewritten to the proxy (host only). npm gets `replace-registry-host=always` for the same reason.
- **Classifier:** the echoed `$ … --frozen-lockfile` line was matched as "lockfile out of date"; command lines are now ignored. Old pnpm on new Node (`ERR_INVALID_THIS`) is now an engine mismatch, so another Node version is tried. Corepack HTTP errors count as network.
- **Node 16 image:** its corepack can't use the http proxy, so Node 16 uses the bundled yarn 1 and pnpm 8 instead (image rebuilt).

**Run 2 (2026-11-07, after the fixes): 61/65 = 93.8% — gate passed.** No connection drops.

- **Rungs that worked (per folder):** lockfile 91, plain 16, legacy peer deps 6, other Node 1.
- **Time per repo:** p50 45s, max 803s.

Remaining 4 failures (none is a general problem with the ladder):

| Repo                                     | Why                                                                               |
| ---------------------------------------- | --------------------------------------------------------------------------------- |
| bradtraversy-proshop-v2                  | An install script downloads from the internet; the sandbox blocks it, as intended |
| beaucarnes-mern-exercise-tracker-mongodb | The npm proxy got a one-off 500 from npmjs for one tarball                        |
| sandermoen-instaclone                    | npm cache `EEXIST` race inside gVisor                                             |
| akalanka47000-tasklist                   | The project's own `prepare` script runs git and fails                             |
