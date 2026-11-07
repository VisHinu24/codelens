# Sandbox host setup (worker)

The worker runs every evaluated project inside a fresh, locked-down Docker container (see `packages/sandbox`). In production that container uses **gVisor** (`runsc`), which intercepts system calls in user space, so untrusted student code never talks to the host kernel directly.

gVisor only runs on **Linux**. There are three ways to get it, and the same code works with all of them. You only change two settings in `.env`:

| Setup                              | `SANDBOX_DOCKER`                  | `SANDBOX_RUNTIME` | Use for                                                     |
| ---------------------------------- | --------------------------------- | ----------------- | ----------------------------------------------------------- |
| Docker Desktop (Windows/macOS)     | `docker`                          | `runc`            | Building CodeLens. Weaker isolation: **no untrusted repos** |
| WSL2 Ubuntu + gVisor (this laptop) | `wsl.exe -d Ubuntu --exec docker` | `runsc`           | Developing and testing the sandbox                          |
| Linux server (e.g. DigitalOcean)   | `docker`                          | `runsc`           | Benchmark runs and production                               |

Postgres, Redis and S3 keep running in Docker Desktop either way. Only sandboxes use the WSL/Linux engine.

## WSL2 Ubuntu (one-time)

1. Open **Ubuntu** from the Start menu.
2. Run:
   ```bash
   bash /mnt/d/codelens/scripts/wsl-sandbox-setup.sh
   ```
   It asks for your Ubuntu password once. It installs Docker Engine and gVisor inside Ubuntu, registers `runsc`, and checks that a gVisor container starts.
3. If the script says so, run `wsl --shutdown` in Windows once (so the `docker` group applies).
4. In `D:\codelens\.env` set:
   ```
   SANDBOX_DOCKER=wsl.exe -d Ubuntu --exec docker
   SANDBOX_RUNTIME=runsc
   ```
   Use `--exec`, not `--`: with `--`, WSL runs the command through a Linux shell that expands `# Sandbox host setup (worker)

The worker runs every evaluated project inside a fresh, locked-down Docker container (see `packages/sandbox`). In production that container uses **gVisor** (`runsc`), which intercepts system calls in user space, so untrusted student code never talks to the host kernel directly.

gVisor only runs on **Linux**. There are three ways to get it, and the same code works with all of them. You only change two settings in `.env`:

| Setup                              | `SANDBOX_DOCKER`                  | `SANDBOX_RUNTIME` | Use for                                                     |
| ---------------------------------- | --------------------------------- | ----------------- | ----------------------------------------------------------- |
| Docker Desktop (Windows/macOS)     | `docker`                          | `runc`            | Building CodeLens. Weaker isolation: **no untrusted repos** |
| WSL2 Ubuntu + gVisor (this laptop) | `wsl.exe -d Ubuntu --exec docker` | `runsc`           | Developing and testing the sandbox                          |
| Linux server (e.g. DigitalOcean)   | `docker`                          | `runsc`           | Benchmark runs and production                               |

Postgres, Redis and S3 keep running in Docker Desktop either way. Only sandboxes use the WSL/Linux engine.

## WSL2 Ubuntu (one-time)

1. Open **Ubuntu** from the Start menu.
2. Run:
   ```bash
   bash /mnt/d/codelens/scripts/wsl-sandbox-setup.sh
   ```
   It asks for your Ubuntu password once. It installs Docker Engine and gVisor inside Ubuntu, registers `runsc`, and checks that a gVisor container starts.
3. If the script says so, run `wsl --shutdown` in Windows once (so the `docker` group applies).
4. In `D:\codelens\.env` set:
   ```
   SANDBOX_DOCKER=wsl.exe -d Ubuntu --exec docker
   ```

inside arguments (e.g. `$0`, `$!`) before Docker sees them. 5. Build the sandbox images in that engine, then run the exit-gate tests:

```bash
npm run sandbox:images
npm run test:sandbox
```

**Notes:**

- Docker Desktop's "WSL integration" for Ubuntu must stay **off**. Otherwise the two Docker engines clash. It's off today.
- gVisor on WSL2 works but isn't an officially supported setup. If it ever misbehaves, use a Linux server.

## Linux server (DigitalOcean etc.)

Ubuntu 22.04/24.04, 2+ vCPU, 8 GB RAM recommended (one sandbox needs about 4 GB):

```bash
# Docker Engine: https://docs.docker.com/engine/install/ubuntu/
curl -fsSL https://get.docker.com | sudo sh
# gVisor: https://gvisor.dev/docs/user_guide/install/
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  | sudo tee /etc/apt/sources.list.d/gvisor.list > /dev/null
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install && sudo systemctl restart docker
```

Then set `SANDBOX_RUNTIME=runsc`, run `npm run sandbox:images`, and run `npm run test:sandbox`.

## Check it

```bash
./scripts/check-sandbox.sh
```

It confirms Docker is reachable, then runs a throwaway container under the configured runtime. With `runsc`, `dmesg` inside the container prints gVisor's boot banner instead of the host kernel log.
