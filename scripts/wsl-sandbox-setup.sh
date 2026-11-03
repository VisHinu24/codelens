#!/usr/bin/env bash
# One-time setup of the CodeLens sandbox host inside WSL2 Ubuntu:
#   - Docker Engine (separate from Docker Desktop, which keeps running Postgres/Redis/S3)
#   - gVisor (runsc), registered as a Docker runtime
#
# Run it from an Ubuntu terminal (it asks for your Ubuntu password once):
#   bash /mnt/d/codelens/scripts/wsl-sandbox-setup.sh
#
# Safe to run again; every step checks what's already there.
set -euo pipefail

say() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }

if ! grep -qi microsoft /proc/version; then
  echo "This script is for WSL2 Ubuntu. On a normal Linux server, see docs/dev/sandbox-host.md." >&2
  exit 1
fi
if [ "$(ps -p 1 -o comm=)" != "systemd" ]; then
  echo "systemd is not running in this distro. Add '[boot]\nsystemd=true' to /etc/wsl.conf, run 'wsl --shutdown' in Windows, then retry." >&2
  exit 1
fi

say "Installing Docker Engine"
if ! command -v dockerd >/dev/null 2>&1; then
  sudo apt-get update
  sudo apt-get install -y ca-certificates curl gnupg
  sudo install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
    | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y docker-ce docker-ce-cli containerd.io
else
  echo "already installed: $(dockerd --version)"
fi

say "Installing gVisor (runsc)"
if ! command -v runsc >/dev/null 2>&1; then
  curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor --yes -o /usr/share/keyrings/gvisor-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" \
    | sudo tee /etc/apt/sources.list.d/gvisor.list >/dev/null
  sudo apt-get update
  sudo apt-get install -y runsc
else
  echo "already installed: $(runsc --version | head -1)"
fi

say "Registering runsc with Docker"
sudo runsc install
sudo systemctl enable --now docker
sudo systemctl restart docker

say "Letting $USER use Docker without sudo"
if ! id -nG "$USER" | grep -qw docker; then
  sudo usermod -aG docker "$USER"
  NEED_RELOGIN=1
fi

say "Checking"
SG="sg docker -c"
$SG "docker info --format 'runtimes: {{range \$k, \$v := .Runtimes}}{{\$k}} {{end}}'"
$SG "docker run --rm --runtime=runsc --network=none --cap-drop=ALL --user=65534:65534 alpine:3 sh -c 'echo sandbox ok: \$(uname -r)'"
$SG "docker run --rm --runtime=runsc alpine:3 dmesg" | head -n 3

echo
echo "Done. gVisor sandboxes work in this Ubuntu."
if [ "${NEED_RELOGIN:-0}" = 1 ]; then
  echo "Close this terminal and run 'wsl --shutdown' in Windows once, so the docker group applies."
fi
