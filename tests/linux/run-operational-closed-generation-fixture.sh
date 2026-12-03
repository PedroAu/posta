#!/bin/bash
set -euo pipefail

test -f /.dockerenv
test "$(cat /run/posta-operational-closed-fixture-only)" = disposable-operational-closed
test "$(cat /proc/1/comm)" = systemd

candidate=/app/infra/aws/candidates/operational-closed
runtime=/etc/systemd/system
target=posta-operational-closed.target
release=/opt/posta/releases/operational-closed-v1
cleanup() {
	systemctl stop "$target" >/dev/null 2>&1 || true
	rm -f \
		"$runtime/$target" \
		"$runtime/system-posta.slice" \
		"$runtime/posta-operational-closed.socket" \
		"$runtime/posta-receiver.socket" \
		"$runtime/posta-coordinator-supervisor.service" \
		"$runtime/posta-coordinator.service" \
		"$runtime/posta-receiver.service" \
		"$runtime/posta-worker.service"
	rm -rf /opt/posta/releases /opt/posta/data /var/lib/posta-coordinator \
		/run/posta-operational-closed-migration-backups
	systemctl daemon-reload
}
diagnose() {
	systemctl status --no-pager "$target" posta-coordinator-supervisor.service \
		posta-coordinator.service posta-receiver.service posta-worker.service >&2 || true
	journalctl --no-pager -u posta-coordinator.service -u posta-receiver.service \
		-u posta-worker.service -n 120 >&2 || true
}
reset_closed() {
	systemctl stop "$target" >/dev/null 2>&1 || true
	systemctl reset-failed >/dev/null 2>&1 || true
}
assert_generation_down() {
	for _ in $(seq 1 240); do
		if ! systemctl is-active --quiet posta-coordinator-supervisor.service && \
			! systemctl is-active --quiet posta-coordinator.service && \
			! systemctl is-active --quiet posta-receiver.service && \
			! systemctl is-active --quiet posta-worker.service; then break; fi
		sleep 0.05
	done
	for unit in posta-coordinator-supervisor posta-coordinator posta-receiver posta-worker; do
		! systemctl is-active --quiet "$unit.service"
	done
	! systemctl is-active --quiet posta-operational-closed.socket
	! systemctl is-active --quiet posta-receiver.socket
	test ! -S /run/posta-operational-closed.sock
	test ! -S /run/posta-public-intake/http.sock
}
start_closed() {
	systemctl start "$target"
	for unit in posta-coordinator-supervisor posta-coordinator posta-receiver posta-worker; do
		systemctl is-active --quiet "$unit.service"
	done
	test -S /run/posta-public-intake/http.sock
}
contain_signal() {
	role=$1
	signal_name=$2
	start_closed
	pid=$(systemctl show -P MainPID "$role.service")
	cgroup=$(systemctl show -P ControlGroup "$role.service")
	test "$pid" -gt 1
	kill "-$signal_name" "$pid"
	assert_generation_down
	if test -e "/sys/fs/cgroup$cgroup/cgroup.procs"; then
		test ! -s "/sys/fs/cgroup$cgroup/cgroup.procs"
	fi
	reset_closed
}
trap cleanup EXIT INT TERM
trap diagnose ERR

groupadd --system posta-channel
for name in posta-coordinator posta-receiver posta-worker; do
	useradd --system --no-create-home --gid posta-channel "$name"
done
coordinator_uid=$(id -u posta-coordinator)
channel_gid=$(getent group posta-channel | cut -d: -f3)
install -d -o root -g root -m 0755 "$release" "$release/bin" "$release/units"
cp -a /app/server /app/scripts "$release/"
cp -L --reflink=never /usr/local/bin/node "$release/bin/node"
cp -L --reflink=never /usr/bin/python3 "$release/bin/python3"
for file in "$candidate"/*; do
	cp "$file" "$release/units/$(basename "$file")"
done
# The disposable fixture shortens only its own pinned fragment. Production bytes
# retain the candidate's ten-second watchdog.
sed -i 's/^WatchdogSec=10s$/WatchdogSec=6s/' \
	"$release/units/posta-coordinator-supervisor.service"
sed -i 's/^TimeoutStopSec=10s$/TimeoutStopSec=2s/' "$release/units"/*.service
chown -R root:root /opt/posta/releases
find /opt/posta/releases -type d -exec chmod 0755 {} +
find "$release" -type f -exec chmod 0444 {} +
chmod 0555 "$release/bin/node" "$release/bin/python3"
for file in "$release/units"/*; do
	cp "$file" "$runtime/$(basename "$file")"
done
/usr/bin/python3 -I -B "$release/scripts/prepare-operational-closed-integrity.py"
test ! -L "$release/bin/node"
test ! -L "$release/bin/python3"
test "$(stat -c %h "$release/bin/node")" = 1
test "$(stat -c %h "$release/bin/python3")" = 1
install -d -o posta-coordinator -g posta-channel -m 0750 \
	/opt/posta/data /var/lib/posta-coordinator
NODE_ENV=test POSTA_OPERATIONAL_CLOSED_FIXTURE=1 \
	POSTA_COORDINATOR_UID="$coordinator_uid" POSTA_CHANNEL_GID="$channel_gid" \
	/usr/local/bin/node /app/tests/helpers/prepare-operational-closed-generation-fixture.mjs

before=$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)
systemctl daemon-reload
systemd-analyze verify \
	"$target" system-posta.slice posta-operational-closed.socket posta-receiver.socket \
	posta-coordinator-supervisor.service posta-coordinator.service \
	posta-receiver.service posta-worker.service

systemctl start "$target"
for unit in posta-coordinator-supervisor posta-coordinator posta-receiver posta-worker; do
	systemctl is-active --quiet "$unit.service"
	test "$(systemctl show -P Restart "$unit.service")" = no
	test "$(systemctl show -P PrivateNetwork "$unit.service")" = yes
	test "$(systemctl show -P RestrictAddressFamilies "$unit.service")" = AF_UNIX
done
systemctl is-active --quiet posta-operational-closed.socket
systemctl is-active --quiet posta-receiver.socket
test -S /run/posta-operational-closed.sock
test -S /run/posta-public-intake/http.sock
test "$(stat -c %a /run/posta-operational-closed.sock)" = 660
test "$(stat -c %U /run/posta-operational-closed.sock)" = posta-coordinator
test "$(stat -c %G /run/posta-operational-closed.sock)" = posta-channel
python3 - <<'PY'
import socket
stream = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
stream.settimeout(5)
stream.connect('/run/posta-public-intake/http.sock')
stream.sendall(b'POST /anything HTTP/1.1\r\nHost: posta.invalid\r\nContent-Length: 4\r\nConnection: close\r\n\r\ntest')
response = bytearray()
while True:
    chunk = stream.recv(4096)
    if not chunk:
        break
    response.extend(chunk)
stream.close()
head, body = bytes(response).split(b'\r\n\r\n', 1)
assert head.startswith(b'HTTP/1.1 503 Service Unavailable\r\n')
headers = {line.split(b':', 1)[0].strip().lower(): line.split(b':', 1)[1].strip().lower() for line in head.split(b'\r\n')[1:]}
assert headers[b'cache-control'] == b'no-store'
assert headers[b'referrer-policy'] == b'no-referrer'
assert body == b'Service Unavailable\n'
PY

coordinator_pid=$(systemctl show -P MainPID posta-coordinator.service)
receiver_pid=$(systemctl show -P MainPID posta-receiver.service)
worker_pid=$(systemctl show -P MainPID posta-worker.service)
test "$coordinator_pid" -gt 1
test "$receiver_pid" -gt 1
test "$worker_pid" -gt 1
case "$(systemctl show -P ControlGroup posta-coordinator.service)" in
	*/system.slice/system-posta.slice/posta-coordinator.service) ;;
	*) exit 1 ;;
esac
for path in /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db; do
	fd_path=$(find "/proc/$coordinator_pid/fd" -lname "$path" | head -1)
	test -n "$fd_path"
	fd_flags=$(awk '/^flags:/ {print $2}' "/proc/$coordinator_pid/fdinfo/$(basename "$fd_path")")
	test $((8#$fd_flags & 3)) -eq 0
	! find "/proc/$receiver_pid/fd" -lname "$path" | grep -q .
	! find "/proc/$worker_pid/fd" -lname "$path" | grep -q .
done
test "$before" = "$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)"
for path in /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db; do
	test ! -e "$path-wal"
	test ! -e "$path-shm"
	test ! -e "$path-journal"
done

reset_closed
assert_generation_down
test "$before" = "$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)"

# A pre-existing SQLite sidecar is rejected before any generation is admitted.
install -o posta-coordinator -g posta-channel -m 0640 /dev/null \
	/var/lib/posta-coordinator/spool.db-wal
if systemctl start "$target"; then
	echo "operational CLOSED accepted a pre-existing SQLite sidecar" >&2
	exit 1
fi
assert_generation_down
rm -f /var/lib/posta-coordinator/spool.db-wal
reset_closed

# Replacing a database with byte-identical content still changes the pinned
# inode identity and tears down the already-running generation.
start_closed
cp --reflink=never /opt/posta/data/posta.db /opt/posta/data/posta.db.next
chown posta-coordinator:posta-channel /opt/posta/data/posta.db.next
chmod 0640 /opt/posta/data/posta.db.next
mv /opt/posta/data/posta.db.next /opt/posta/data/posta.db
assert_generation_down
reset_closed

# Any post-READY drift in an executed artifact is detected by continuous rehash.
start_closed
cp "$release/scripts/posta-worker-operational-closed.mjs" /run/worker-entry.original
printf '\n' >> "$release/scripts/posta-worker-operational-closed.mjs"
assert_generation_down
cp /run/worker-entry.original "$release/scripts/posta-worker-operational-closed.mjs"
chown root:root "$release/scripts/posta-worker-operational-closed.mjs"
chmod 0444 "$release/scripts/posta-worker-operational-closed.mjs"
rm -f /run/worker-entry.original
reset_closed

# Every peer is monitored independently. A stopped or killed role removes the
# full generation, including both sockets, rather than leaving a false 503.
for role in posta-coordinator posta-receiver posta-worker; do
	contain_signal "$role" STOP
	contain_signal "$role" KILL
done
contain_signal posta-coordinator-supervisor STOP
contain_signal posta-coordinator-supervisor KILL

chmod 0660 /var/lib/posta-coordinator/spool.db
if systemctl start "$target"; then
	echo "operational CLOSED accepted weakened spool permissions" >&2
	exit 1
fi
assert_generation_down

test "$before" = "$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)"
echo '{"productionMode":true,"publicHttpStatus":503,"cacheControl":"no-store","referrerPolicy":"no-referrer","coordinatorOpenedMainReadOnly":true,"coordinatorOpenedSpoolReadOnly":true,"sourceHashesStable":true,"sqliteSidecarsAbsent":true,"preexistingSidecarRejected":true,"databaseReplacementContained":true,"artifactDriftContained":true,"peersDataDenied":true,"peerProtocol":"health-close-only","peerSigstopContained":true,"peerSigkillContained":true,"supervisorSigstopContained":true,"supervisorSigkillContained":true,"reconciliationRequired":true,"authorityCurrent":false,"recoveryValidated":false,"admission":false,"ack":false,"deletePermitted":false,"send":false,"productionReady":false,"weakenedSpoolRejected":true}'
