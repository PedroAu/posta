#!/bin/bash
# Disposable, network-isolated systemd proof of the real allowlisted supervisor.
set -euo pipefail
test -f /.dockerenv
test "$(cat /run/posta-allowlisted-fixture-only)" = disposable-allowlisted
test ! -e /opt/posta-supervisor
test ! -e /var/lib/posta-supervisor
install -d -m 0700 /opt/posta-supervisor/lib /var/lib/posta-supervisor
install -d -m 0755 /opt/posta-runtime/roles
install -m 0600 /app/scripts/posta-supervisor-bootstrap.py /opt/posta-supervisor/lib/posta-supervisor-bootstrap.py
install -m 0600 /app/scripts/posta-supervisor-allowlisted.py /opt/posta-supervisor/lib/posta-supervisor-allowlisted.py
install -m 0600 /app/scripts/posta_generation_ledger.py /opt/posta-supervisor/lib/posta_generation_ledger.py
/usr/bin/python3 -I -B /app/scripts/prepare-supervisor-integrity.py
install -m 0555 /app/tests/linux/verify-role-data-boundary.py /opt/posta-runtime/roles/verify-role-data-boundary.py
groupadd --system posta-channel
for name in posta-coordinator posta-receiver posta-worker; do
  useradd --system --no-create-home -g posta-channel "$name"
done
install -d -o posta-coordinator -g posta-channel -m 0700 /opt/posta/data /var/lib/posta-coordinator
sqlite3 /opt/posta/data/posta.db 'PRAGMA journal_mode=WAL; CREATE TABLE fixture (id INTEGER PRIMARY KEY);'
sqlite3 /var/lib/posta-coordinator/spool.db 'PRAGMA journal_mode=WAL; CREATE TABLE fixture (id INTEGER PRIMARY KEY);'
for path in \
  /opt/posta/data/posta.db-wal \
  /opt/posta/data/posta.db-shm \
  /var/lib/posta-coordinator/spool.db-wal \
  /var/lib/posta-coordinator/spool.db-shm; do
  install -o posta-coordinator -g posta-channel -m 0600 /dev/null "$path"
done
chown posta-coordinator:posta-channel /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db
chmod 0600 /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db
cat > /etc/systemd/system/system-posta.slice <<'EOF'
[Unit]
Description=Disposable Posta allowlisted generation slice
[Slice]
EOF
cat > /etc/systemd/system/posta-coordinator-supervisor.service <<'EOF'
[Unit]
Requires=system-posta.slice
After=system-posta.slice
[Service]
Type=notify
NotifyAccess=main
WatchdogSec=3s
TimeoutAbortSec=2s
TimeoutStartSec=30s
TimeoutStopSec=10s
ExecStart=/usr/bin/python3 -I -B /opt/posta-supervisor/lib/posta-supervisor-allowlisted.py
Delegate=yes
KillMode=control-group
Restart=no
UMask=0077
EOF
for name in coordinator receiver worker; do
  delay=
  boundary=
  if test "$name" = worker; then delay='ExecStartPre=/usr/bin/sleep 2'; fi
  if test "$name" = coordinator; then
    boundary='ReadWritePaths=/opt/posta/data /var/lib/posta-coordinator'
  else
    boundary='InaccessiblePaths=/opt/posta/data /var/lib/posta-coordinator'
  fi
  cat > "/etc/systemd/system/posta-$name.service" <<EOF
[Unit]
BindsTo=posta-coordinator-supervisor.service
After=posta-coordinator-supervisor.service
[Service]
Type=simple
Slice=system-posta.slice
User=posta-$name
Group=posta-channel
Restart=no
$delay
ExecStart=/usr/bin/python3 -I -B /opt/posta-runtime/roles/verify-role-data-boundary.py $name
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
$boundary
ProtectControlGroups=yes
EOF
done
role_digest=$(sha256sum /opt/posta-runtime/roles/verify-role-data-boundary.py | awk '{print $1}')
coordinator_fragment=$(sha256sum /etc/systemd/system/posta-coordinator.service | awk '{print $1}')
receiver_fragment=$(sha256sum /etc/systemd/system/posta-receiver.service | awk '{print $1}')
worker_fragment=$(sha256sum /etc/systemd/system/posta-worker.service | awk '{print $1}')
cat > /opt/posta-supervisor/lib/posta-role-policy.json <<EOF
{"version":3,"artifacts":{"/opt/posta-runtime/roles/verify-role-data-boundary.py":"$role_digest"},"fragments":{"posta-coordinator.service":"$coordinator_fragment","posta-receiver.service":"$receiver_fragment","posta-worker.service":"$worker_fragment"},"units":{"posta-coordinator.service":{"ExecStart":[{"path":"/usr/bin/python3","argv":["/usr/bin/python3","-I","-B","/opt/posta-runtime/roles/verify-role-data-boundary.py","coordinator"],"ignoreFailure":false}],"ExecCondition":[],"ExecStartPre":[],"ExecStartPost":[],"ExecReload":[],"ExecStop":[],"ExecStopPost":[]},"posta-receiver.service":{"ExecStart":[{"path":"/usr/bin/python3","argv":["/usr/bin/python3","-I","-B","/opt/posta-runtime/roles/verify-role-data-boundary.py","receiver"],"ignoreFailure":false}],"ExecCondition":[],"ExecStartPre":[],"ExecStartPost":[],"ExecReload":[],"ExecStop":[],"ExecStopPost":[]},"posta-worker.service":{"ExecStart":[{"path":"/usr/bin/python3","argv":["/usr/bin/python3","-I","-B","/opt/posta-runtime/roles/verify-role-data-boundary.py","worker"],"ignoreFailure":false}],"ExecCondition":[],"ExecStartPre":[{"path":"/usr/bin/sleep","argv":["/usr/bin/sleep","2"],"ignoreFailure":false}],"ExecStartPost":[],"ExecReload":[],"ExecStop":[],"ExecStopPost":[]}}}
EOF
chmod 0600 /opt/posta-supervisor/lib/posta-role-policy.json
systemctl daemon-reload
systemctl start --no-block posta-coordinator-supervisor.service posta-coordinator.service posta-receiver.service posta-worker.service
for _ in $(seq 1 600); do
  if systemctl is-active --quiet posta-coordinator-supervisor.service && \
      systemctl is-active --quiet posta-coordinator.service && \
      systemctl is-active --quiet posta-receiver.service && \
      systemctl is-active --quiet posta-worker.service; then break; fi
  sleep 0.05
done
for unit in posta-coordinator-supervisor posta-coordinator posta-receiver posta-worker; do
  systemctl is-active --quiet "$unit.service"
done
test -f /var/lib/posta-supervisor/generation.dirty
sleep 4
for unit in posta-coordinator-supervisor posta-coordinator posta-receiver posta-worker; do
  systemctl is-active --quiet "$unit.service"
done
test "$(systemctl show -P Result posta-coordinator-supervisor.service)" = success
tamper_message=
tamper_target=
if test "${POSTA_TAMPER_ROLE:-0}" = 1; then
  tamper_target=/opt/posta-runtime/roles/verify-role-data-boundary.py
  tamper_message='changed role bytes'
elif test "${POSTA_TAMPER_SUPERVISOR:-0}" = 1; then
  tamper_target=/opt/posta-supervisor/lib/posta_generation_ledger.py
  tamper_message='changed supervisor chain bytes'
elif test "${POSTA_EXTRA_ROLE_PROCESS:-0}" = 1; then
  /usr/bin/sleep 300 &
  rogue_pid=$!
  printf '%s\n' "$rogue_pid" > /sys/fs/cgroup/system.slice/system-posta.slice/posta-worker.service/cgroup.procs
  tamper_message='additional role process'
elif test "${POSTA_WEAKEN_ROLE_SANDBOX:-0}" = 1; then
  sed -i 's/^PrivateNetwork=yes$/PrivateNetwork=no/' /etc/systemd/system/posta-worker.service
  systemctl daemon-reload
  tamper_message='weakened loaded role sandbox'
elif test "${POSTA_TAMPER_ROLE_UNIT:-0}" = 1; then
  tamper_target=/etc/systemd/system/posta-worker.service
  tamper_message='changed role unit bytes'
elif test "${POSTA_EXTRA_COORDINATOR_UID_PROCESS:-0}" = 1; then
  setpriv --reuid "$(id -u posta-coordinator)" --regid "$(getent group posta-channel | cut -d: -f3)" \
    --clear-groups /usr/bin/sleep 300 &
  rogue_pid=$!
  tamper_message='external coordinator UID process'
fi
if test -n "$tamper_message"; then
  if test -n "$tamper_target"; then
    printf '\n# altered after startup\n' >> "$tamper_target"
  fi
  for _ in $(seq 1 200); do
    if test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed; then break; fi
    sleep 0.05
  done
  test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed
  for _ in $(seq 1 400); do
    if ! systemctl is-active --quiet posta-coordinator.service && \
        ! systemctl is-active --quiet posta-receiver.service && \
        ! systemctl is-active --quiet posta-worker.service; then break; fi
    sleep 0.05
  done
  for unit in posta-coordinator posta-receiver posta-worker; do ! systemctl is-active --quiet "$unit.service"; done
  if test "${POSTA_EXTRA_COORDINATOR_UID_PROCESS:-0}" = 1; then
    kill -0 "$rogue_pid"
    kill "$rogue_pid"
    wait "$rogue_pid" || true
  fi
  test -f /var/lib/posta-supervisor/generation.dirty
  echo "allowlisted supervisor detected $tamper_message, retired the slice and stayed dirty"
  exit 0
fi
systemctl stop posta-coordinator-supervisor.service
for _ in $(seq 1 400); do
  if ! systemctl is-active --quiet posta-coordinator.service && \
      ! systemctl is-active --quiet posta-receiver.service && \
      ! systemctl is-active --quiet posta-worker.service; then break; fi
  sleep 0.05
done
for unit in posta-coordinator posta-receiver posta-worker; do ! systemctl is-active --quiet "$unit.service"; done
test -f /var/lib/posta-supervisor/generation.dirty
systemctl start --no-block posta-coordinator-supervisor.service
for _ in $(seq 1 200); do
  if test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed; then break; fi
  sleep 0.05
done
test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed
test -f /var/lib/posta-supervisor/generation.dirty
echo 'allowlisted supervisor enforced the owner-only data boundary, tolerated bounded startup, stayed closed and refused dirty restart'
