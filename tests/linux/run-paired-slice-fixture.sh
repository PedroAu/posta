#!/bin/bash
# Disposable privileged systemd container: synthetic services, no network/data.
set -euo pipefail
test -f /.dockerenv
test "$(cat /run/posta-paired-fixture-only)" = disposable-slice
scenario=${1:-stop}
test "$scenario" = stop || test "$scenario" = crash || test "$scenario" = hang || test "$scenario" = sqlite
test ! -e /opt/posta-supervisor
test ! -e /var/lib/posta-supervisor
install -d -m 0700 /opt/posta-supervisor/lib /var/lib/posta-supervisor
install -m 0600 /app/scripts/posta-supervisor-bootstrap.py /opt/posta-supervisor/lib/posta-supervisor-bootstrap.py
install -m 0600 /app/scripts/posta_generation_ledger.py /opt/posta-supervisor/lib/posta_generation_ledger.py
cat > /etc/systemd/system/posta-coordinator-supervisor.service <<'EOF'
[Service]
Type=notify
NotifyAccess=main
Delegate=yes
Restart=no
WatchdogSec=3s
TimeoutAbortSec=2s
ExecStart=/usr/bin/python3 -I -B /app/tests/linux/posta-slice-supervisor-fixture.py
EOF
pids=()
for name in posta-coordinator posta-receiver posta-worker; do
  ! id "$name" >/dev/null 2>&1
  ! systemctl cat "$name.service" >/dev/null 2>&1
done
groupadd --system posta-channel
for name in posta-coordinator posta-receiver posta-worker; do useradd --system --no-create-home -g posta-channel "$name"; done
cat > /etc/systemd/system/posta-coordinator.service <<'EOF'
[Unit]
BindsTo=posta-coordinator-supervisor.service
After=posta-coordinator-supervisor.service
[Service]
Type=notify
NotifyAccess=main
TimeoutStartSec=30
TimeoutStopSec=2
Slice=system-posta.slice
User=posta-coordinator
Group=posta-channel
RuntimeDirectory=posta-intake-channel
RuntimeDirectoryMode=0750
Environment=NODE_ENV=test POSTA_TEST_SLICE=1
ExecStart=/usr/bin/python3 -I -B /app/scripts/posta-intake-peer.py coordinator-paired /usr/bin/python3 -I -B /app/tests/linux/paired-peer-role-fixture.py coordinator
Restart=no
EOF
cat > /etc/systemd/system/posta-receiver.socket <<'EOF'
[Unit]
BindsTo=posta-coordinator.service posta-coordinator-supervisor.service
After=posta-coordinator-supervisor.service
[Socket]
ListenStream=/run/posta-public-intake/http.sock
FileDescriptorName=public-intake
SocketMode=0600
DirectoryMode=0750
RemoveOnStop=yes
EOF
cat > /etc/systemd/system/posta-receiver.service <<'EOF'
[Unit]
BindsTo=posta-coordinator.service posta-coordinator-supervisor.service
Requires=posta-receiver.socket
After=posta-receiver.socket posta-coordinator-supervisor.service
[Service]
Type=notify
NotifyAccess=main
TimeoutStartSec=30
TimeoutStopSec=2
Slice=system-posta.slice
User=posta-receiver
Group=posta-channel
Environment=NODE_ENV=test POSTA_TEST_SLICE=1
Sockets=posta-receiver.socket
ExecStart=/usr/bin/python3 -I -B /app/scripts/posta-intake-peer.py receiver /usr/bin/python3 -I -B /app/tests/linux/paired-peer-role-fixture.py receiver
Restart=no
EOF
cat > /etc/systemd/system/posta-worker.service <<'EOF'
[Unit]
BindsTo=posta-coordinator.service posta-coordinator-supervisor.service
After=posta-coordinator-supervisor.service
[Service]
Type=simple
TimeoutStopSec=2
Slice=system-posta.slice
User=posta-worker
Group=posta-channel
Environment=NODE_ENV=test POSTA_TEST_SLICE=1
ExecStart=/usr/bin/python3 -I -B /app/scripts/posta-intake-peer.py worker /usr/bin/python3 -I -B /app/tests/linux/paired-peer-role-fixture.py worker
Restart=no
EOF
systemctl daemon-reload
systemctl start --no-block posta-coordinator-supervisor.service
for _ in $(seq 1 200); do
  if test -f /var/lib/posta-supervisor/generation.dirty && journalctl -u posta-coordinator-supervisor.service --no-pager -o cat | grep -Fxq fixture-supervisor-recorded; then break; fi
  sleep 0.05
done
test -f /var/lib/posta-supervisor/generation.dirty
journalctl -u posta-coordinator-supervisor.service --no-pager -o cat | grep -Fx fixture-supervisor-recorded
systemctl start posta-receiver.socket
systemctl start --no-block posta-coordinator.service
for _ in $(seq 1 100); do
  if test -S /run/posta-intake-channel/coordinator.sock && test -S /run/posta-intake-channel/worker.sock; then break; fi
  sleep 0.05
done
test -S /run/posta-intake-channel/worker.sock
runuser -u posta-worker -g posta-channel -- python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(15); s.connect("/run/posta-intake-channel/worker.sock"); assert s.recv(1)==b""' &
attacker=$!
sleep 0.1
systemctl start --no-block posta-receiver.service
systemctl start --no-block posta-worker.service
wait "$attacker"
for _ in $(seq 1 400); do
  if systemctl is-active --quiet posta-coordinator.service && systemctl is-active --quiet posta-receiver.service && systemctl is-active --quiet posta-worker.service; then break; fi
  sleep 0.05
done
for name in posta-coordinator posta-receiver posta-worker; do
  systemctl is-active --quiet "$name.service"
  pid=$(systemctl show -P MainPID "$name.service")
  test "$pid" -gt 1
  pids+=("$pid")
  test "$(systemctl show -P ControlGroup "$name.service")" = "/system.slice/system-posta.slice/$name.service"
  kill -STOP "$pid"
  for _ in $(seq 1 100); do
    if test "$(awk '/^State:/ {print $2}' "/proc/$pid/status")" = T; then break; fi
    sleep 0.01
  done
  test "$(awk '/^State:/ {print $2}' "/proc/$pid/status")" = T
done
test "$(awk '$1 == "populated" {print $2}' /sys/fs/cgroup/system.slice/system-posta.slice/cgroup.events)" = 1
if test "$scenario" = sqlite; then
  systemd-run --quiet --unit=posta-sqlite-writer --slice=system-posta.slice /usr/bin/python3 -I -B /app/tests/linux/paused-sqlite-writer-fixture.py
  for _ in $(seq 1 200); do
    if test -f /run/posta-sqlite-writer-ready; then break; fi
    sleep 0.05
  done
  test -f /run/posta-sqlite-writer-ready
  writer_pid=$(cat /run/posta-sqlite-writer-ready)
  test "$writer_pid" = "$(systemctl show -P MainPID posta-sqlite-writer.service)"
  test "$(systemctl show -P ControlGroup posta-sqlite-writer.service)" = /system.slice/system-posta.slice/posta-sqlite-writer.service
  kill -STOP "$writer_pid"
  for _ in $(seq 1 100); do
    if test "$(awk '/^State:/ {print $2}' "/proc/$writer_pid/status")" = T; then break; fi
    sleep 0.01
  done
  test "$(awk '/^State:/ {print $2}' "/proc/$writer_pid/status")" = T
fi
if test "$scenario" = stop || test "$scenario" = sqlite; then
  systemctl kill --kill-who=main --signal=SIGUSR1 posta-coordinator-supervisor.service
elif test "$scenario" = crash; then
  systemctl kill --kill-who=main --signal=SIGKILL posta-coordinator-supervisor.service
else
  supervisor_pid=$(systemctl show -P MainPID posta-coordinator-supervisor.service)
  test "$supervisor_pid" -gt 1
  kill -STOP "$supervisor_pid"
  test "$(awk '/^State:/ {print $2}' "/proc/$supervisor_pid/status")" = T
fi
for _ in $(seq 1 400); do
  if ! systemctl is-active --quiet posta-coordinator.service && ! systemctl is-active --quiet posta-receiver.service && ! systemctl is-active --quiet posta-worker.service && ! systemctl is-active --quiet posta-receiver.socket; then break; fi
  sleep 0.05
done
for name in posta-coordinator posta-receiver posta-worker; do ! systemctl is-active --quiet "$name.service"; done
! systemctl is-active --quiet posta-receiver.socket
for pid in "${pids[@]}"; do
  if test -e "/proc/$pid/status"; then
    test "$(awk '/^State:/ {print $2}' "/proc/$pid/status")" = Z
  fi
done
if test "$scenario" = stop || test "$scenario" = sqlite; then
  journalctl -u posta-coordinator-supervisor.service --no-pager -o cat | grep -Fx '{"retired": true, "admission": false, "ack": false}'
fi
if test "$scenario" = sqlite; then
  if test -e "/proc/$writer_pid/status"; then
    test "$(awk '/^State:/ {print $2}' "/proc/$writer_pid/status")" = Z
  fi
  test "$(systemctl show -P MainPID posta-sqlite-writer.service)" = 0
  python3 -c 'import sqlite3; db=sqlite3.connect("/run/posta-sqlite-fixture.sqlite"); assert db.execute("PRAGMA integrity_check").fetchone()==("ok",); assert db.execute("SELECT COUNT(*) FROM writes").fetchone()==(0,); db.close()'
fi
if test "$scenario" = hang; then
  test "$(systemctl show -P Result posta-coordinator-supervisor.service)" = watchdog
fi
test -f /var/lib/posta-supervisor/generation.dirty
systemctl reset-failed posta-coordinator-supervisor.service
systemctl start --no-block posta-coordinator-supervisor.service
for _ in $(seq 1 200); do
  if test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed; then break; fi
  sleep 0.05
done
test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed
test -f /var/lib/posta-supervisor/generation.dirty
systemctl reset-failed
systemctl start --no-block posta-worker.service posta-receiver.socket
for _ in $(seq 1 200); do
  if test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed && test "$(systemctl show -P MainPID posta-worker.service)" = 0 && ! systemctl is-active --quiet posta-receiver.socket; then break; fi
  sleep 0.05
done
test "$(systemctl show -P ActiveState posta-coordinator-supervisor.service)" = failed
test "$(systemctl show -P MainPID posta-worker.service)" = 0
! systemctl is-active --quiet posta-receiver.socket
test ! -S /run/posta-public-intake/http.sock
if test -e /sys/fs/cgroup/system.slice/system-posta.slice/cgroup.events; then
  test "$(awk '$1 == "populated" {print $2}' /sys/fs/cgroup/system.slice/system-posta.slice/cgroup.events)" = 0
fi
echo "supervisor $scenario, stopped roles killed, dirty restart refused; no admission"
