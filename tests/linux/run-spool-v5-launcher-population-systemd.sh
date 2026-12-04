#!/bin/sh
# This starts only a disposable synthetic unit in a private systemd container.
set -eu

DOCKER=${DOCKER:-docker}
IMAGE=posta-systemd-fixture:20261202
IMAGE_ID=sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29
NAME="posta-v5-launcher-population-$$"
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)

cleanup() {
    "$DOCKER" rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

test "$("$DOCKER" image inspect "$IMAGE" --format '{{.Id}}')" = "$IMAGE_ID"
"$DOCKER" run -d --name "$NAME" \
    --cap-add=SYS_ADMIN --security-opt seccomp=unconfined \
    --cgroupns private --network none --pids-limit 128 \
    --mount "type=bind,src=$ROOT,dst=/workspace,readonly" \
    --tmpfs /run --tmpfs /run/lock --tmpfs /tmp \
    --entrypoint /bin/sh "$IMAGE" \
    -c 'mount -o remount,rw /sys/fs/cgroup && exec /sbin/init' >/dev/null

ready=false
for _attempt in $(seq 1 20); do
    state=$("$DOCKER" exec "$NAME" systemctl is-system-running 2>/dev/null || true)
    case "$state" in running|degraded) ready=true; break ;; esac
    sleep 0.5
done
test "$ready" = true
"$DOCKER" exec "$NAME" python3 -B /workspace/tests/linux/run-spool-v5-launcher-population-systemd.py
