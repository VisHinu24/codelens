# Phase 4: Sandbox (security first)

Source: [PRD.md](../PRD.md) (CodeLens — PRD & Execution Plan, v1 MERN).
Tick each box when it's done. Don't start Phase 5 until the exit gate passes.

---

## Checklist

- [x] Fresh, disposable container per evaluation; never on the API host
- [x] gVisor runtime, non-root user, read-only base image, dropped capabilities, seccomp profile, no privileged mode — _seccomp: Docker's default profile (runc) plus gVisor's own syscall filtering; see notes_
- [x] Limits: 2 vCPU, 4 GB RAM, 10 GB disk, 30-min wall clock, process cap
- [x] Network: egress only to npm proxy/cache during install; no egress during run
- [x] Base images with Node 16 / 18 / 20 / 22 + MongoDB 5–7
- [x] `postinstall` allowed only in sandbox; flag network/file access outside project
- [x] Sandbox teardown guaranteed on success, failure and timeout

---

## Exit gate 4

- [x] Malicious test repos (crypto-miner loop, outbound exfil attempt, fork bomb, writes outside project) are contained and killed; nothing escapes

---

## How a sandbox is built (`packages/sandbox`)

| Resource                     | Details                                                                                                                                                                                                                                         |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network `cl-<id>`            | `--internal` (no route out) on its own private /24. MongoDB and the npm proxy get fixed addresses, written into the app's `/etc/hosts`.                                                                                                         |
| Volume `cl-<id>-work`        | `/work`: project source, `node_modules` and caches. **The only writable disk.**                                                                                                                                                                 |
| App container                | Node 16/18/20/22 image. Runs as uid 1000, `--read-only` root, `--cap-drop=ALL`, `no-new-privileges`, private IPC, `--init`, and `--runtime=runsc` (gVisor) when configured. Limits: 2 CPUs, 4 GB RAM (no swap), 512 processes, 4096 open files. |
| MongoDB container (optional) | `mongo:5.0/6.0/7.0`, uid 999, read-only, no capabilities, database on tmpfs, 0.5 CPU / 768 MB                                                                                                                                                   |
| npm proxy (shared)           | Verdaccio on its own network with internet. It's attached to a sandbox network **only during install**. Nobody can log in or publish, so one evaluation can't plant packages for another.                                                       |

- **Nothing from the host is mounted.** The project is streamed in as a tar archive (without `node_modules` or `.git`) and unpacked by the unprivileged user.
- **Install mode:** the proxy is attached and npm/yarn/pnpm/corepack point at it. It's the only reachable host.
- **Run mode:** the proxy is detached, so nothing outside the sandbox is reachable.
- **Time limits:**
  - **Whole sandbox:** 30 minutes (configurable), then everything is killed.
  - **Per command:** a timeout also kills the whole sandbox.
- **Disk limit:** a watchdog checks `/work` every 15 s and kills the sandbox above 10 GB. Docker can't cap volume size on most hosts, including WSL2 and ext4.
- **Teardown:**
  - **Every run:** `Sandbox.run()` always removes containers, network and volume (on success, on a thrown error, and on a timeout) and verifies nothing is left.
  - **Crash safety:** every resource is labelled with its evaluation and an expiry time. The worker's **reaper** removes expired ones on start-up and every 5 minutes, which covers workers that crash.
- **Watcher (`infra/sandbox/watch.cjs`):** preloaded into every Node process (`NODE_OPTIONS=--require`), so it also sees `postinstall` scripts. It records connections and DNS lookups to other hosts, writes outside the project, and `curl`/`wget`/`nc`-style commands, along with the package and script that did it. It only _records_; the network and read-only filesystem do the blocking. It's best-effort, because a hostile script could delete its log, but that doesn't weaken the blocking.
- **gVisor vs runc:**
  - **Hitting a limit:** under gVisor, a memory or process limit stops the whole sandbox (`killed: 'limit'`); under runc only the offending process dies. Both count as contained, and the code detects both.
  - **Seccomp:** under runc, Docker's default seccomp profile applies. Under gVisor, the app's system calls go to gVisor's own kernel, and gVisor itself runs under a strict seccomp filter.
- **Known narrow channel:** during install, a script could encode data into a package name it requests from the proxy, which forwards the request to registry.npmjs.org. Only npm's servers would see it, so it isn't usable as a way to send data to an attacker. Install time is also limited.

## Where sandboxes run

`SANDBOX_DOCKER` and `SANDBOX_RUNTIME` in `.env` choose the host (see [sandbox-host.md](../dev/sandbox-host.md)):

| Setup                              | Settings                                      | Status                                                        |
| ---------------------------------- | --------------------------------------------- | ------------------------------------------------------------- |
| WSL2 Ubuntu + gVisor (this laptop) | `"wsl.exe -d Ubuntu --exec docker"` + `runsc` | Set up via `scripts/wsl-sandbox-setup.sh`; **current `.env`** |
| Docker Desktop                     | `docker` + `runc`                             | Works; weaker isolation (dev only)                            |
| Linux server / CI                  | `docker` + `runsc`                            | CI job added (GitHub Actions, gVisor)                         |

## Build notes

- **Docker CLI, not a client library.** The same code drives Docker Desktop, the WSL2 engine (through `wsl.exe`) or a Linux server. Arguments are always arrays, never shell strings. Images build from a context streamed over stdin, so no host paths are involved.
- **Fixed IPs + `/etc/hosts` instead of Docker DNS.** Docker's embedded DNS (`127.0.0.11`) doesn't answer inside gVisor. That's how the first gVisor run failed: installs couldn't find the proxy, and apps couldn't find MongoDB. I confirmed it with a side-by-side runc/runsc test. Fixed addresses work on both runtimes, and every other name lookup now fails immediately.
- **Images:** `codelens/sandbox-node:{16,18,20,22}` (Debian bookworm-slim, plus Python/make/g++ so native modules can compile offline using the bundled Node headers, and git), `mongo:{5.0,6.0,7.0}`, and `codelens/npm-proxy:1`. Build them with `npm run sandbox:images`.
- **Bugs found by the tests:**
  - The watcher missed raw-IP connections, because Node passes `net.connect()` options as an internal array. Fixed.
  - Under gVisor, a sandbox that stopped itself at a limit wasn't noticed. It's now detected and reported as `killed: 'limit'`.

## Exit gate results

`npm run test:sandbox`: 11 tests. Each one also checks that no container, network or volume is left afterwards.

| Malicious repo / check                                                                                                            | Result (gVisor and runc)                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Crypto miner (hashing on every core)                                                                                              | Held to ≤ 2 CPUs, killed at the deadline                                                 |
| Fork bomb                                                                                                                         | Stopped at the process cap (runc: runs into the deadline; gVisor: sandbox stops at once) |
| Memory bomb                                                                                                                       | Stopped at the memory limit                                                              |
| Disk filler                                                                                                                       | Killed when `/work` passes the disk limit                                                |
| Exfiltration in `postinstall` (HTTPS, raw IP, DNS, `curl`, host Postgres, gateway, Docker socket)                                 | All blocked; flagged with package + script                                               |
| Escape attempts (`/etc`, `/usr`, `/`, the watcher file, `/proc/sysrq-trigger`, `mount`, `chown` to root, `/etc/shadow`, `docker`) | All blocked; project folder still writable; flagged                                      |
| Real install via proxy, then nothing reachable                                                                                    | Passes                                                                                   |
| Teardown on thrown error / command timeout / crashed worker (reaper)                                                              | Nothing left                                                                             |
| MongoDB on the private network                                                                                                    | Reachable from the app only                                                              |

| Run                         | Result    |
| --------------------------- | --------- |
| gVisor (WSL2 Ubuntu, runsc) | **11/11** |
| Docker Desktop (runc)       | **11/11** |

## Status

| Check                                    | State                                              |
| ---------------------------------------- | -------------------------------------------------- |
| Lint, format, type-check                 | Passing                                            |
| Unit + integration tests                 | Passing                                            |
| Sandbox exit gate, gVisor and runc       | 11/11 each                                         |
| CI sandbox job (GitHub Actions + gVisor) | Added; runs on the next push                       |
| Not yet used by the pipeline             | Phase 5 (install) and 7 (run) call `Sandbox.run()` |
