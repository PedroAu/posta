#!/bin/sh
# Disposable proof of private cgroup remount and a synthetic systemd unit.
# The workspace is read-only; no host cgroup is mounted. It loads candidate
# units for property inspection but never starts a Posta unit.
set -eu

DOCKER=${DOCKER:-docker}
IMAGE=${POSTA_SYSTEMD_FIXTURE_IMAGE:-posta-systemd-fixture:20261202}
IMAGE_ID=sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29
NAME="posta-private-systemd-probe-$$"
UNIT=synthetic-private-systemd-probe.service
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)

cleanup() {
    "$DOCKER" rm -f "$NAME" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

command -v "$DOCKER" >/dev/null 2>&1
test "$("$DOCKER" image inspect "$IMAGE" --format '{{.Id}}')" = "$IMAGE_ID"

"$DOCKER" run -d --name "$NAME" \
    --cap-add=SYS_ADMIN \
    --security-opt seccomp=unconfined \
    --cgroupns private \
    --network none \
    --mount "type=bind,src=$ROOT,dst=/workspace,readonly" \
    --pids-limit 256 \
    --tmpfs /run \
    --tmpfs /run/lock \
    --tmpfs /tmp \
    --entrypoint /bin/sh "$IMAGE" \
    -c 'mount -o remount,rw /sys/fs/cgroup && exec /sbin/init' >/dev/null

ready=false
for _attempt in $(seq 1 20); do
    state=$("$DOCKER" exec "$NAME" systemctl is-system-running 2>/dev/null || true)
    case "$state" in
        running|degraded) ready=true; break ;;
    esac
    sleep 0.5
done
test "$ready" = true

mount_flags=$("$DOCKER" exec "$NAME" findmnt -no OPTIONS /sys/fs/cgroup)
printf '%s\n' "$mount_flags" | grep -Eq '(^|,)rw(,|$)'
"$DOCKER" exec "$NAME" test -w /sys/fs/cgroup

"$DOCKER" exec "$NAME" systemd-run --unit="$UNIT" \
    --property=DynamicUser=yes \
    --property=PrivateNetwork=yes \
    --property=ProtectSystem=strict \
    --property=PrivateTmp=yes \
    /bin/sleep 30 >/dev/null

main_pid=
control_group=
for _attempt in $(seq 1 10); do
    main_pid=$("$DOCKER" exec "$NAME" systemctl show -p MainPID --value "$UNIT" 2>/dev/null || true)
    control_group=$("$DOCKER" exec "$NAME" systemctl show -p ControlGroup --value "$UNIT" 2>/dev/null || true)
    case "$main_pid" in
        ''|0|1) sleep 0.2 ;;
        *)
            if [ "$control_group" = "/system.slice/$UNIT" ]; then
                break
            fi
            sleep 0.2
            ;;
    esac
done
case "$main_pid" in ''|0|1) exit 1 ;; esac
test "$control_group" = "/system.slice/$UNIT"

properties=$("$DOCKER" exec "$NAME" systemctl show \
    -p DynamicUser -p PrivateNetwork -p ProtectSystem -p PrivateTmp "$UNIT")
printf '%s\n' "$properties" | grep -Fxq 'DynamicUser=yes'
printf '%s\n' "$properties" | grep -Fxq 'PrivateNetwork=yes'
printf '%s\n' "$properties" | grep -Fxq 'ProtectSystem=strict'
printf '%s\n' "$properties" | grep -Fxq 'PrivateTmp=yes'

running_units=$("$DOCKER" exec "$NAME" systemctl list-units --type=service --state=running \
    --no-legend --no-pager || true)
if printf '%s\n' "$running_units" | grep -Eq 'posta-[^[:space:]]+\.service'; then
    exit 1
fi

"$DOCKER" exec "$NAME" systemctl stop "$UNIT" >/dev/null
"$DOCKER" exec "$NAME" python3 /workspace/tests/linux/verify-operational-v2-effective-properties.py
printf '{"systemd":true,"privateCgroupWritable":true,"syntheticUnitObserved":true,"postaServicesStarted":false}\n'
