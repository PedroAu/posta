#!/bin/bash
# Disposable Docker systemd container only; no AWS, Posta data or network.
set -euo pipefail
test -f /.dockerenv
test -f /run/posta-paired-fixture-only
test "$(cat /run/posta-paired-fixture-only)" = disposable
test -f /opt/posta-fixture/posta-intake-peer.py
test -f /opt/posta-fixture/paired-peer-role-fixture.py
for name in posta-coordinator posta-receiver posta-worker; do
  ! id "$name" >/dev/null 2>&1
  ! systemctl cat "$name.service" >/dev/null 2>&1
done
groupadd --system posta-channel
for name in posta-coordinator posta-receiver posta-worker; do useradd --system --no-create-home -g posta-channel "$name"; done
cat > /etc/systemd/system/posta-coordinator.service <<'EOF'
[Service]
Type=notify
NotifyAccess=main
TimeoutStartSec=30
User=posta-coordinator
Group=posta-channel
RuntimeDirectory=posta-intake-channel
RuntimeDirectoryMode=0750
Environment=NODE_ENV=test
ExecStart=/usr/bin/python3 -I -B /opt/posta-fixture/posta-intake-peer.py coordinator-paired /usr/bin/python3 -I -B /opt/posta-fixture/paired-peer-role-fixture.py coordinator
Restart=no
EOF
cat > /etc/systemd/system/posta-receiver.socket <<'EOF'
[Unit]
BindsTo=posta-coordinator.service
[Socket]
ListenStream=/run/posta-public-intake/http.sock
FileDescriptorName=public-intake
SocketMode=0600
DirectoryMode=0750
RemoveOnStop=yes
EOF
cat > /etc/systemd/system/posta-receiver.service <<'EOF'
[Unit]
BindsTo=posta-coordinator.service
Requires=posta-receiver.socket
After=posta-receiver.socket
[Service]
Type=notify
NotifyAccess=main
TimeoutStartSec=30
User=posta-receiver
Group=posta-channel
Environment=NODE_ENV=test
Sockets=posta-receiver.socket
ExecStart=/usr/bin/python3 -I -B /opt/posta-fixture/posta-intake-peer.py receiver /usr/bin/python3 -I -B /opt/posta-fixture/paired-peer-role-fixture.py receiver
Restart=no
EOF
cat > /etc/systemd/system/posta-worker.service <<'EOF'
[Unit]
BindsTo=posta-coordinator.service
[Service]
Type=simple
User=posta-worker
Group=posta-channel
Environment=NODE_ENV=test
ExecStart=/usr/bin/python3 -I -B /opt/posta-fixture/posta-intake-peer.py worker /usr/bin/python3 -I -B /opt/posta-fixture/paired-peer-role-fixture.py worker
Restart=no
EOF
systemctl daemon-reload
systemctl start posta-receiver.socket
systemctl start --no-block posta-coordinator.service
for _ in $(seq 1 100); do
  if test -S /run/posta-intake-channel/coordinator.sock && test -S /run/posta-intake-channel/worker.sock; then break; fi
  sleep 0.05
done
test -S /run/posta-intake-channel/coordinator.sock
test -S /run/posta-intake-channel/worker.sock
# Same UID as the worker but not its unit's MainPID must not authenticate.
runuser -u posta-worker -g posta-channel -- python3 -c 'import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(15); s.connect("/run/posta-intake-channel/worker.sock"); assert s.recv(1)==b""' &
attacker=$!
sleep 0.1
systemctl start --no-block posta-receiver.service
systemctl start --no-block posta-worker.service
wait "$attacker"
for _ in $(seq 1 200); do
  if systemctl is-active --quiet posta-coordinator.service && systemctl is-active --quiet posta-receiver.service && systemctl is-active --quiet posta-worker.service; then break; fi
  sleep 0.05
done
for name in posta-coordinator posta-receiver posta-worker; do
  systemctl is-active --quiet "$name.service"
  pid=$(systemctl show -P MainPID "$name.service")
  test "$pid" -gt 1
  test "$(stat -c %U "/proc/$pid")" = "$name"
done
journalctl -u posta-coordinator.service --no-pager -o cat | grep -Fx 'fixture-coordinator-ready'
journalctl -u posta-receiver.service --no-pager -o cat | grep -Fx 'fixture-receiver-ready'
journalctl -u posta-worker.service --no-pager -o cat | grep -Fx 'fixture-worker-ready'
test ! -e /run/posta-intake-channel/coordinator.sock
test ! -e /run/posta-intake-channel/worker.sock
systemctl kill --kill-who=main --signal=SIGKILL posta-coordinator.service
for _ in $(seq 1 200); do
  if ! systemctl is-active --quiet posta-receiver.service && ! systemctl is-active --quiet posta-worker.service && ! systemctl is-active --quiet posta-receiver.socket; then break; fi
  sleep 0.05
done
for unit in posta-receiver.service posta-worker.service posta-receiver.socket; do ! systemctl is-active --quiet "$unit"; done
systemctl stop posta-receiver.service posta-worker.service posta-coordinator.service posta-receiver.socket
systemctl reset-failed posta-coordinator.service
echo 'paired synthetic roles authenticated; same-UID non-service process refused'
echo 'coordinator death stopped receiver, worker and public socket'
# Also fail before either peer authenticates: an activating coordinator must
# not leave the public socket active after it dies.
systemctl start posta-receiver.socket
for _ in $(seq 1 100); do
  if test "$(systemctl show -P ActiveState posta-coordinator.service)" = activating; then break; fi
  sleep 0.05
done
test "$(systemctl show -P ActiveState posta-coordinator.service)" = activating
systemctl kill --kill-who=main --signal=SIGKILL posta-coordinator.service
for _ in $(seq 1 200); do
  if ! systemctl is-active --quiet posta-receiver.socket; then break; fi
  sleep 0.05
done
! systemctl is-active --quiet posta-receiver.socket
systemctl stop posta-coordinator.service posta-receiver.socket
systemctl reset-failed posta-coordinator.service
echo 'coordinator death during startup stopped public socket'
# Reproduce the ordering cycle present if a notify coordinator waits for a
# receiver whose unit is ordered After=coordinator. Never use this as a fix.
mkdir -p /etc/systemd/system/posta-receiver.service.d
printf '[Unit]\nAfter=posta-coordinator.service\n' > /etc/systemd/system/posta-receiver.service.d/fixture-order.conf
systemctl daemon-reload
systemctl start posta-receiver.socket
systemctl start --no-block posta-coordinator.service
systemctl start --no-block posta-receiver.service
systemctl start --no-block posta-worker.service
sleep 1
test "$(systemctl show -P ActiveState posta-coordinator.service)" = activating
test "$(systemctl show -P ActiveState posta-receiver.service)" = inactive
systemctl list-jobs --no-legend | grep -Eq 'posta-receiver\.service[[:space:]]+start[[:space:]]+waiting'
systemctl stop posta-receiver.service posta-worker.service posta-coordinator.service posta-receiver.socket
echo 'ordering cycle reproduced in disposable fixture'
