#!/usr/bin/env sh
# Checks the worker host can start sandbox containers with the configured runtime.
set -eu

RUNTIME="${SANDBOX_RUNTIME:-runc}"

if ! docker info >/dev/null 2>&1; then
  echo "FAIL: Docker daemon is not reachable. Start Docker and retry." >&2
  exit 1
fi

if ! docker info --format '{{json .Runtimes}}' | grep -q "\"$RUNTIME\""; then
  echo "FAIL: Docker has no '$RUNTIME' runtime registered. See docs/dev/sandbox-host.md." >&2
  exit 1
fi

docker run --rm --runtime="$RUNTIME" --network=none --read-only --cap-drop=ALL --user 65534:65534 \
  alpine:3 sh -c 'echo "sandbox ok: $(uname -sr)"'

if [ "$RUNTIME" = "runsc" ]; then
  docker run --rm --runtime=runsc alpine:3 dmesg | head -n 3
fi

echo "OK: sandbox runtime '$RUNTIME' works."
