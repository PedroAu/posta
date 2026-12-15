#!/bin/sh
# Private policy 9 bootstrap with two spool peers. No runtime selection.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd -P)
image=posta-systemd-fixture:20261202
expected=sha256:2112f316cbc398294094df1850c75d4b70a0c50f4fb9a4b495f7a2c521b42d29
entry=d6ad3ee04c557c33d347cc1df24ef00ca109b9a718a2f8b77abf13246ba88b51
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
for module in posta_supervisor_spool_closed_pair posta_spool_closed_pair_peer \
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
    --entrypoint /bin/sh "$expected" -ec 'mount -o remount,rw /sys/fs/cgroup && exec /sbin/init')
for i in $(seq 1 30); do
    state=$(docker exec "$container" systemctl is-system-running 2>/dev/null || true)
    case "$state" in running|degraded) break;; esac
    sleep 0.5
done
echo "$entry  /fixture/spool-v5-fd6-pair-systemd.py" | docker exec -i "$container" sha256sum -c -
if ! docker exec "$container" /usr/bin/python3 -I -B /fixture/spool-v5-fd6-pair-systemd.py driver; then
    docker exec "$container" journalctl --no-pager -n 45 -u posta-intake-coordinator -u posta-coordinator-supervisor
    exit 1
fi
