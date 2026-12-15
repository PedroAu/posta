#!/bin/sh
# Private policy 9 five-role inventory. No runtime selection.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
image=posta-systemd-fixture:20261202
expected=sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29
entry=1a69f641d6a6cb737e0cf96dcf9e308966b169b7c702ed017295c0d0dfffd8cd
test "$(docker image inspect "$image" --format '{{.Id}}')" = "$expected"
stage=$(mktemp -d)
container=
cleanup() {
    if test -n "$container"; then docker rm -f "$container" >/dev/null 2>&1 || true; fi
    rm -rf "$stage"
}
trap cleanup EXIT INT TERM
cp "$root/tests/linux/spool-v5-fd6-systemd.py" "$stage/"
cp "$root/tests/linux/spool-v5-fd6-pair-systemd.py" "$stage/"
cp "$root/tests/linux/spool-v5-five-systemd.py" "$root/tests/linux/spool_v5_structural_collector.py" "$stage/"
cp "$root/tests/linux/spool-v5-five-systemd.mjs" "$stage/"
mkdir -p "$stage/server/intake"
cp "$root/server/plain-data.mjs" "$stage/server/"
cp "$root/server/intake/strict-json.mjs" "$root/server/intake/operational-supervisor-spool-closed-v5.mjs" "$stage/server/intake/"
chmod 755 "$stage/server" "$stage/server/intake"
chmod 444 "$stage"/*.mjs "$stage/server"/*.mjs "$stage/server/intake"/*.mjs
for module in posta-authority-v2-dispatch-unix-peer posta-witness-observe-peer posta-witness-observe-unix \
    posta_supervisor_spool_closed_pair posta_spool_closed_pair_peer \
    posta-spool-authority-unix-peer posta-spool-witness-observe-peer \
    posta_intake_coordinator_openat posta_spool_closed_launcher_population \
    posta_supervisor_operation_scope posta_spool_scope_protocol posta_supervisor_spool_closed_v5 \
    posta_supervisor_spool_closed_scope; do
    cp "$root/scripts/$module.py" "$stage/"
done
chmod 755 "$stage"
chmod 444 "$stage"/*.py
container=$(docker run -d --pull=never --network none --cgroupns private --pids-limit 128 \
    --cap-add SYS_ADMIN --cap-add SYS_PTRACE --security-opt seccomp=unconfined \
    --mount "type=bind,src=$stage,dst=/fixture,readonly" \
    --tmpfs /run:mode=0755 --tmpfs /run/lock --tmpfs /tmp:mode=1777 \
    --entrypoint /bin/sh "$expected" -ec 'mount -o remount,rw /sys/fs/cgroup &&
        test "$(findmnt -n -o FSTYPE -M /run)" = tmpfs &&
        mount --make-shared /run && exec /sbin/init')
for i in $(seq 1 30); do
    state=$(docker exec "$container" systemctl is-system-running 2>/dev/null || true)
    case "$state" in running|degraded) break;; esac
    sleep 0.5
done
echo "$entry  /fixture/spool-v5-five-systemd.py" | docker exec -i "$container" sha256sum -c -
if ! docker exec "$container" /usr/bin/python3 -I -B /fixture/spool-v5-five-systemd.py driver; then
    docker exec "$container" journalctl --no-pager -n 45 -u posta-intake-coordinator -u posta-coordinator-supervisor
    exit 1
fi
