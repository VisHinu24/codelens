# Sandbox host setup (worker)

The worker runs every evaluated project inside a fresh Docker container. In production that container uses **gVisor** (`runsc`), which intercepts syscalls in user space, so untrusted student code never talks to the host kernel directly.

gVisor only runs on **Linux**. Docker Desktop on Windows and macOS can't use it, so on those machines the worker uses the default `runc` runtime (`SANDBOX_RUNTIME=runc` in `.env`). That's fine for building CodeLens itself, but **never evaluate untrusted repos on a dev laptop.**

Phase 0 only makes the runtime available. The real hardening is Phase 4: limits, network policy, seccomp, and teardown.

## Install gVisor on a Linux worker host

```bash
# Debian/Ubuntu: from https://gvisor.dev/docs/user_guide/install/
sudo apt-get update && sudo apt-get install -y apt-transport-https ca-certificates curl gnupg
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
  | sudo tee /etc/apt/sources.list.d/gvisor.list > /dev/null
sudo apt-get update && sudo apt-get install -y runsc

# Register runsc with Docker and restart it
sudo runsc install
sudo systemctl restart docker
```

Then set `SANDBOX_RUNTIME=runsc` in the worker's `.env`.

## Check it

```bash
./scripts/check-sandbox.sh
```

It confirms Docker is reachable, then runs a throwaway container under the configured runtime. With `runsc`, `dmesg` inside the container prints gVisor's boot banner instead of the host kernel log.
