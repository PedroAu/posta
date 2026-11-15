#!/bin/bash
# Disposable, network-isolated systemd container; synthetic database only.
set -euo pipefail
test -f /.dockerenv
test "$(cat /run/posta-paired-fixture-only)" = disposable-node
test -f /app/scripts/posta-intake-peer.py
test -f /app/tests/helpers/remote-worker-app-child.mjs
scenario=${1:-clear}
test "$scenario" = clear || test "$scenario" = pending
for name in posta-coordinator posta-receiver posta-worker; do
  ! id "$name" >/dev/null 2>&1
  ! systemctl cat "$name.service" >/dev/null 2>&1
done
groupadd --system posta-channel
for name in posta-coordinator posta-receiver posta-worker; do useradd --system --no-create-home -g posta-channel "$name"; done
install -d -m 0770 -o posta-worker -g posta-channel /run/posta-fixture
if test "$scenario" = pending; then touch /run/posta-fixture/pending; fi
cat > /etc/systemd/system/posta-coordinator.service <<'EOF'
[Service]
Type=notify
NotifyAccess=main
WatchdogSec=3s
TimeoutStartSec=30
User=posta-coordinator
Group=posta-channel
RuntimeDirectory=posta-intake-channel
RuntimeDirectoryMode=0750
Environment=NODE_ENV=test FIXTURE_WATCHDOG=1
WorkingDirectory=/app
ExecStart=/usr/bin/python3 -I -B /app/scripts/posta-intake-peer.py coordinator-paired /usr/local/bin/node /app/tests/helpers/remote-worker-coordinator-child.mjs /run/posta-fixture/main.sqlite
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
WatchdogSec=3s
TimeoutStartSec=30
User=posta-receiver
Group=posta-channel
Environment=NODE_ENV=test
Sockets=posta-receiver.socket
WorkingDirectory=/app
ExecStart=/usr/bin/python3 -I -B /app/scripts/posta-intake-peer.py receiver /usr/local/bin/node /app/server/intake/receiver-service.mjs
Restart=no
EOF
cat > /etc/systemd/system/posta-worker.service <<'EOF'
[Unit]
BindsTo=posta-coordinator.service
[Service]
Type=simple
User=posta-worker
Group=posta-channel
Environment=NODE_ENV=test FIXTURE_WATCHDOG=1
WorkingDirectory=/app
ExecStartPre=/bin/sleep 2
ExecStart=/usr/bin/python3 -I -B /app/scripts/posta-intake-peer.py worker /usr/local/bin/node /app/tests/helpers/remote-worker-app-child.mjs /run/posta-fixture/main.sqlite
Restart=no
EOF
systemctl daemon-reload
systemctl start posta-receiver.socket
systemctl start --no-block posta-coordinator.service
systemctl start --no-block posta-receiver.service
systemctl start --no-block posta-worker.service
for _ in $(seq 1 400); do
  if systemctl is-active --quiet posta-coordinator.service && systemctl is-active --quiet posta-receiver.service && test -f /run/posta-fixture/app-ready; then break; fi
  sleep 0.05
done
systemctl is-active --quiet posta-coordinator.service
systemctl is-active --quiet posta-receiver.service
systemctl is-active --quiet posta-worker.service
test -f /run/posta-fixture/app-ready
sleep 4
systemctl is-active --quiet posta-coordinator.service
systemctl is-active --quiet posta-receiver.service
systemctl is-active --quiet posta-worker.service
if test "$scenario" = pending; then
  python3 - <<'PY'
import socket
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(10)
s.connect('/run/posta-public-intake/http.sock')
body = b'List-Unsubscribe=One-Click'
s.sendall(b'POST /u/fixture-secret-token/one-click HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: ' + str(len(body)).encode() + b'\r\n\r\n' + body)
line = s.recv(512).split(b'\r\n', 1)[0]
assert b' 503 ' in line, line
PY
  python3 - <<'PY'
import sqlite3
from pathlib import Path
path = Path('/run/posta-fixture/spool-path').read_text()
with sqlite3.connect('file:' + path + '?mode=ro', uri=True) as db:
    assert db.execute("SELECT COUNT(*) FROM intake_spool_intents WHERE kind='unsubscribe' AND state='pending'").fetchone() == (1,)
PY
fi
systemctl kill --kill-who=main --signal=SIGUSR1 posta-worker.service
if test "$scenario" = pending; then app_result=remote-worker-blocked; coordinator_result=coordinator-blocked; else app_result=remote-worker-complete; coordinator_result=coordinator-once; fi
for _ in $(seq 1 400); do
  if journalctl -u posta-worker.service --no-pager -o cat | grep -Fxq "$app_result"; then break; fi
  sleep 0.05
done
journalctl -u posta-worker.service --no-pager -o cat | grep -Fx "$app_result"
for _ in $(seq 1 200); do
  if journalctl -u posta-coordinator.service --no-pager -o cat | grep -Fxq "$coordinator_result"; then break; fi
  sleep 0.05
done
journalctl -u posta-coordinator.service --no-pager -o cat | grep -Fx "$coordinator_result"
systemctl stop posta-receiver.service posta-worker.service posta-coordinator.service posta-receiver.socket
echo "synthetic Node worker, coordinator and receiver completed over authenticated channels: $scenario"
