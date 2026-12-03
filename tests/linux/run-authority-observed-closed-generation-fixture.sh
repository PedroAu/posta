#!/bin/bash
set -Eeuo pipefail

test -f /.dockerenv
test "$(cat /run/posta-authority-observed-fixture-only)" = disposable-authority-observed
test "$(cat /proc/1/comm)" = systemd

candidate=/app/infra/aws/candidates/authority-observed-closed
egress_candidate=/app/infra/aws/candidates/authority-observed-egress
runtime=/etc/systemd/system
target=posta-authority-observed-closed.target
release=/opt/posta/releases/authority-observed-closed-v1
fixture=/run/posta-authority-observed-fixture
server_pid=
rogue_pid=

cleanup() {
	systemctl stop "$target" >/dev/null 2>&1 || true
	if test -n "$server_pid"; then
		kill "$server_pid" >/dev/null 2>&1 || true
		wait "$server_pid" >/dev/null 2>&1 || true
	fi
	if test -n "$rogue_pid"; then
		kill -KILL "$rogue_pid" >/dev/null 2>&1 || true
		wait "$rogue_pid" >/dev/null 2>&1 || true
	fi
	rm -f \
		"$runtime/$target" \
		"$runtime/system-posta.slice" \
		"$runtime/posta-authority-observed-closed.socket" \
		"$runtime/posta-receiver.socket" \
		"$runtime/posta-authority-observed-supervisor.service" \
		"$runtime/posta-coordinator.service" \
		"$runtime/posta-receiver.service" \
		"$runtime/posta-worker.service" \
		"$runtime/posta-authority-observer-credentials.service" \
		"$runtime/posta-authority-observer.service" \
		"$runtime/posta-authority-egress-guard.service" \
		"$runtime/posta-authority-egress.socket" \
		"$runtime/posta-authority-egress-dialer.service"
	rm -rf /opt/posta/releases /opt/posta/data /var/lib/posta-coordinator \
		/run/posta-operational-closed-migration-backups \
		/run/posta-authority-observer-credentials \
		/etc/posta/credentials "$fixture"
	rm -f /etc/posta/authority-egress.json
	ip address del 8.8.8.8/32 dev lo >/dev/null 2>&1 || true
	systemctl daemon-reload
}
diagnose() {
	printf 'fixture-failed line=%s\n' "${1:-unknown}" >&2
	systemctl cat posta-authority-observer-credentials.service >&2 || true
	systemctl show posta-authority-observer-credentials.service \
		-p LoadCredential -p LoadCredentialEncrypted -p User -p Group \
		-p RootDirectory -p RootImage -p DynamicUser >&2 || true
	find /etc/posta/credentials -maxdepth 1 -type f \
		-printf 'credential-source name=%f mode=%m uid=%U gid=%G size=%s\n' >&2 || true
	find /run/credentials/posta-authority-observer-credentials.service -maxdepth 1 \
		-printf 'credential-runtime name=%f mode=%m uid=%U gid=%G size=%s\n' >&2 || true
	systemctl status --no-pager "$target" posta-authority-observed-supervisor.service \
		posta-coordinator.service posta-receiver.service posta-worker.service \
		posta-authority-observer-credentials.service \
		posta-authority-observer.service posta-authority-egress-guard.service \
		posta-authority-egress-dialer.service >&2 || true
	journalctl --no-pager -u posta-authority-observed-supervisor.service \
		-u posta-coordinator.service -u posta-receiver.service \
		-u posta-worker.service \
		-u posta-authority-observer-credentials.service \
		-u posta-authority-observer.service \
		-u posta-authority-egress-guard.service \
		-u posta-authority-egress-dialer.service -n 240 >&2 || true
	nft list table inet posta_authority_egress >&2 || true
	test ! -f "$fixture/server.log" || cat "$fixture/server.log" >&2
}
reset_closed() {
	systemctl stop "$target" >/dev/null 2>&1 || true
	systemctl reset-failed >/dev/null 2>&1 || true
}
assert_generation_down() {
	service_units=(
		posta-authority-observed-supervisor.service
		posta-coordinator.service
		posta-receiver.service
		posta-worker.service
		posta-authority-observer-credentials.service
		posta-authority-observer.service
		posta-authority-egress-guard.service
		posta-authority-egress-dialer.service
	)
	passive_units=(
		"$target"
		posta-authority-observed-closed.socket
		posta-receiver.socket
		posta-authority-egress.socket
	)
	quiescent=false
	for _ in $(seq 1 240); do
		quiescent=true
		for unit in "${service_units[@]}"; do
			state=$(systemctl show -P ActiveState "$unit")
			job=$(systemctl show -P Job "$unit")
			main_pid=$(systemctl show -P MainPID "$unit")
			control_pid=$(systemctl show -P ControlPID "$unit")
			case "$state" in
				inactive|failed) ;;
				*) quiescent=false ;;
			esac
			test "$main_pid" = 0 || quiescent=false
			test "$control_pid" = 0 || quiescent=false
			test -z "$job" || test "$job" = 0 || quiescent=false
		done
		for unit in "${passive_units[@]}"; do
			state=$(systemctl show -P ActiveState "$unit")
			job=$(systemctl show -P Job "$unit")
			case "$state" in
				inactive|failed) ;;
				*) quiescent=false ;;
			esac
			test -z "$job" || test "$job" = 0 || quiescent=false
		done
		if "$quiescent"; then break; fi
		sleep 0.05
	done
	"$quiescent"
	! systemctl is-active --quiet "$target"
	for unit in posta-authority-observed-supervisor posta-coordinator posta-receiver posta-worker posta-authority-observer-credentials posta-authority-observer posta-authority-egress-guard posta-authority-egress-dialer; do
		! systemctl is-active --quiet "$unit.service"
	done
	! systemctl is-active --quiet posta-authority-observed-closed.socket
	! systemctl is-active --quiet posta-receiver.socket
	! systemctl is-active --quiet posta-authority-egress.socket
	test ! -S /run/posta-authority-observed-closed.sock
	test ! -S /run/posta-public-intake/http.sock
	test ! -S /run/posta-authority-egress/dial.sock
	! nft list table inet posta_authority_egress >/dev/null 2>&1
	test ! -e /run/posta-authority-observer-credentials/authority-observed-closed-v1
	test -d /run/posta-authority-observer-credentials
	test -z "$(find /run/posta-authority-observer-credentials -mindepth 1 -maxdepth 1 -print -quit)"
}
start_closed() {
	before_count=$(test -f "$fixture/attested" && wc -l < "$fixture/attested" || echo 0)
	systemctl start "$target"
	for unit in posta-authority-observed-supervisor posta-coordinator posta-receiver posta-worker posta-authority-observer-credentials posta-authority-observer posta-authority-egress-guard posta-authority-egress-dialer; do
		systemctl is-active --quiet "$unit.service"
	done
	for _ in $(seq 1 100); do
		after_count=$(test -f "$fixture/attested" && wc -l < "$fixture/attested" || echo 0)
		test "$after_count" -gt "$before_count" && break
		sleep 0.05
	done
	test "$after_count" -gt "$before_count"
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
contain_external_uid() {
	role=$1
	start_closed
	uid=$(id -u "$role")
	gid=$(id -g "$role")
	/usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups \
		/usr/bin/sleep 30 &
	rogue_pid=$!
	for _ in $(seq 1 40); do
		test -r "/proc/$rogue_pid/status" && \
			test "$(awk '/^Uid:/ {print $2}' "/proc/$rogue_pid/status")" = "$uid" && break
		sleep 0.025
	done
	test "$(awk '/^Uid:/ {print $2}' "/proc/$rogue_pid/status")" = "$uid"
	assert_generation_down
	kill -KILL "$rogue_pid" >/dev/null 2>&1 || true
	wait "$rogue_pid" >/dev/null 2>&1 || true
	rogue_pid=
	reset_closed
}
trap cleanup EXIT INT TERM
trap 'diagnose "$LINENO"' ERR

groupadd --system posta-channel
groupadd --system posta-observer-credentials
for name in posta-coordinator posta-receiver posta-worker posta-authority-observer posta-authority-egress-dialer; do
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
for file in "$egress_candidate"/*.service "$egress_candidate"/*.socket; do
	cp "$file" "$release/units/$(basename "$file")"
done
sed -i 's/^TimeoutStopSec=10s$/TimeoutStopSec=2s/' "$release/units"/*.service
chown -R root:root /opt/posta/releases
find /opt/posta/releases -type d -exec chmod 0755 {} +
find "$release" -type f -exec chmod 0444 {} +
chmod 0555 "$release/bin/node" "$release/bin/python3"
for file in "$release/units"/*; do
	cp "$file" "$runtime/$(basename "$file")"
done

install -d -o posta-coordinator -g posta-channel -m 0750 \
	/opt/posta/data /var/lib/posta-coordinator
printf '%s\n' disposable-operational-closed > /run/posta-operational-closed-fixture-only
NODE_ENV=test POSTA_OPERATIONAL_CLOSED_FIXTURE=1 \
	POSTA_COORDINATOR_UID="$coordinator_uid" POSTA_CHANNEL_GID="$channel_gid" \
	/usr/local/bin/node /app/tests/helpers/prepare-operational-closed-generation-fixture.mjs

install -d -o root -g root -m 0700 "$fixture" /etc/posta/credentials
install -o root -g root -m 0444 \
	"$egress_candidate/authority-egress.example.json" \
	/etc/posta/authority-egress.json
/usr/bin/python3 -I -B "$release/scripts/prepare-authority-observed-closed-integrity.py"
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 \
	-subj /CN=PostaFixtureCA -addext basicConstraints=critical,CA:TRUE \
	-keyout "$fixture/ca.key" -out "$fixture/ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -sha256 -nodes -subj /CN=autoridade-posta.rhcursos.com.br \
	-keyout "$fixture/server.key" -out "$fixture/server.csr" >/dev/null 2>&1
printf '%s\n' 'subjectAltName=DNS:autoridade-posta.rhcursos.com.br' 'extendedKeyUsage=serverAuth' > "$fixture/server.ext"
openssl x509 -req -sha256 -days 1 -in "$fixture/server.csr" \
	-CA "$fixture/ca.crt" -CAkey "$fixture/ca.key" -CAcreateserial \
	-extfile "$fixture/server.ext" -out "$fixture/server.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -sha256 -nodes -subj /CN=posta-authority-observer \
	-keyout "$fixture/client.key" -out "$fixture/client.csr" >/dev/null 2>&1
printf '%s\n' 'extendedKeyUsage=clientAuth' > "$fixture/client.ext"
openssl x509 -req -sha256 -days 1 -in "$fixture/client.csr" \
	-CA "$fixture/ca.crt" -CAkey "$fixture/ca.key" -CAcreateserial \
	-extfile "$fixture/client.ext" -out "$fixture/client.crt" >/dev/null 2>&1
fingerprint=$(openssl x509 -in "$fixture/client.crt" -noout -fingerprint -sha256 | cut -d= -f2 | tr -d : | tr A-F a-f)
FINGERPRINT="$fingerprint" python3 - <<'PY'
import hashlib
import json
import os
from pathlib import Path

root = Path('/run/posta-authority-observed-fixture')
observation = {
    'status': 'DYNAMO_OBSERVED_CLOSED',
    'uncertain': False,
    'tableDescriptionMatchedBeforeAndAfter': True,
    'physicalTableBound': False,
    'administrativeRootsObserved': True,
    'mainHeadObserved': False,
    'dlqQueueStateObserved': False,
    'dlqReservationObserved': False,
    'recoveryReady': False,
    'production': False,
    'clean': False,
    'admission': False,
    'ack': False,
    'deletePermitted': False,
    'send': False,
}
digest = hashlib.sha256(json.dumps(observation, separators=(',', ':')).encode()).hexdigest()
config = {
    'origin': 'https://autoridade-posta.rhcursos.com.br',
    'installationId': 'fixture-installation',
    'generationId': 'fixture-generation',
    'epochId': 'fixture-epoch',
    'sessionId': '11111111-1111-4111-8111-111111111111',
    'apiId': 'abcde',
    'certificateSha256': os.environ['FINGERPRINT'],
    'rootVersion': '7',
    'bindingDigest': '6' * 64,
    'mainWitnessDigest': '1' * 64,
    'dlqWitnessDigest': '2' * 64,
    'mainRootDigest': '3' * 64,
    'dlqRootDigest': '4' * 64,
    'mainBindingDigest': '5' * 64,
    'dlqBindingDigest': '6' * 64,
    'tableDigest': '7' * 64,
    'dynamoObservationDigest': digest,
}
(root / 'observer-config.json').write_text(json.dumps(config, separators=(',', ':')) + '\n')
PY
install -o root -g root -m 0400 "$fixture/observer-config.json" \
	/etc/posta/credentials/posta-authority-observer-config.json
install -o root -g root -m 0400 "$fixture/client.crt" \
	/etc/posta/credentials/posta-authority-observer-certificate.pem
install -o root -g root -m 0400 "$fixture/ca.crt" \
	/etc/posta/credentials/posta-authority-observer-server-ca.pem
systemd-creds encrypt --with-key=host --name=posta-authority-observer-private-key \
	"$fixture/client.key" \
	/etc/posta/credentials/posta-authority-observer-private-key.cred >/dev/null
chown root:root /etc/posta/credentials/posta-authority-observer-private-key.cred
chmod 0400 /etc/posta/credentials/posta-authority-observer-private-key.cred

NODE_ENV=test /usr/local/bin/node \
	/app/tests/helpers/authority-observed-mtls-server.mjs \
	>"$fixture/server.log" 2>&1 &
server_pid=$!
for _ in $(seq 1 100); do
	test -f "$fixture/ready" && break
	! kill -0 "$server_pid" 2>/dev/null && exit 1
	sleep 0.05
done
test -f "$fixture/ready"

printf '8.8.8.8 autoridade-posta.rhcursos.com.br\n' >> /etc/hosts
ip address add 8.8.8.8/32 dev lo
systemctl start systemd-resolved.service
install -d -o root -g root -m 0755 /run/posta-authority-egress
NODE_ENV=production /usr/bin/python3 - <<'PY'
import importlib.util
from pathlib import Path
import pwd

source = Path('/opt/posta/releases/authority-observed-closed-v1/scripts/posta-authority-egress-guard.py')
spec = importlib.util.spec_from_file_location('fixture_guard_preflight', source)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
config, digest, _ = module.load_config()
uid = pwd.getpwnam('posta-authority-egress-dialer').pw_uid
try:
    module.ensure_table(uid)
    state = module.refresh_once(config, digest, uid)
    assert state['addresses'] == ['8.8.8.8']
finally:
    module.cleanup_table()
    try:
        module.STATE.unlink()
    except FileNotFoundError:
        pass
PY

before=$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)
systemctl daemon-reload
systemd-analyze verify \
	"$target" system-posta.slice posta-authority-observed-closed.socket \
	posta-receiver.socket posta-authority-observed-supervisor.service \
	posta-coordinator.service posta-receiver.service posta-worker.service \
	posta-authority-observer-credentials.service \
	posta-authority-observer.service posta-authority-egress-guard.service \
	posta-authority-egress.socket posta-authority-egress-dialer.service

start_closed
for unit in posta-authority-observed-supervisor posta-coordinator posta-receiver posta-worker posta-authority-observer-credentials posta-authority-observer posta-authority-egress-guard posta-authority-egress-dialer; do
	test "$(systemctl show -P Restart "$unit.service")" = no
done
for unit in posta-authority-observed-supervisor posta-coordinator posta-receiver posta-worker posta-authority-observer-credentials posta-authority-observer; do
	test "$(systemctl show -P PrivateNetwork "$unit.service")" = yes
	test "$(systemctl show -P RestrictAddressFamilies "$unit.service")" = AF_UNIX
done
test "$(systemctl show -P PrivateNetwork posta-authority-egress-guard.service)" = no
test "$(systemctl show -P PrivateNetwork posta-authority-egress-dialer.service)" = no
test "$(systemctl show -P RestrictAddressFamilies posta-authority-egress-dialer.service | tr ' ' '\n' | sort | paste -sd ' ')" = 'AF_INET AF_INET6 AF_UNIX'
test -S /run/posta-authority-egress/dial.sock
guard_ready=$(systemctl show -P ActiveEnterTimestampMonotonic posta-authority-egress-guard.service)
observer_ready=$(systemctl show -P ActiveEnterTimestampMonotonic posta-authority-observer.service)
test "$guard_ready" -gt 0
test "$observer_ready" -ge "$guard_ready"
nft list table inet posta_authority_egress | grep -F 'meta skuid' >/dev/null
nft list table inet posta_authority_egress | grep -F 'tcp dport 443' >/dev/null
nft list table inet posta_authority_egress | grep -F '8.8.8.8' >/dev/null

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
head, body = bytes(response).split(b'\r\n\r\n', 1)
assert head.startswith(b'HTTP/1.1 503 Service Unavailable\r\n')
headers = {line.split(b':', 1)[0].strip().lower(): line.split(b':', 1)[1].strip().lower() for line in head.split(b'\r\n')[1:]}
assert headers[b'cache-control'] == b'no-store'
assert headers[b'referrer-policy'] == b'no-referrer'
assert body == b'Service Unavailable\n'
PY

coordinator_pid=$(systemctl show -P MainPID posta-coordinator.service)
observer_pid=$(systemctl show -P MainPID posta-authority-observer.service)
receiver_pid=$(systemctl show -P MainPID posta-receiver.service)
worker_pid=$(systemctl show -P MainPID posta-worker.service)
for path in /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db; do
	fd_path=$(find "/proc/$coordinator_pid/fd" -lname "$path" | head -1)
	test -n "$fd_path"
	fd_flags=$(awk '/^flags:/ {print $2}' "/proc/$coordinator_pid/fdinfo/$(basename "$fd_path")")
	test $((8#$fd_flags & 3)) -eq 0
	for pid in "$observer_pid" "$receiver_pid" "$worker_pid"; do
		! find "/proc/$pid/fd" -lname "$path" | grep -q .
	done
done
for pid in "$coordinator_pid" "$observer_pid" "$receiver_pid" "$worker_pid"; do
	! tr '\0' '\n' < "/proc/$pid/environ" | grep -Eq '^(AWS_|SES_|SQS_|SEND_ENABLED=|TEST_SEND_ENABLED=|EMAIL_PROVIDER=)'
done
credential_count=0
for fd in /proc/"$observer_pid"/fd/*; do
	flags=$(awk '/^flags:/ {print $2}' "/proc/$observer_pid/fdinfo/$(basename "$fd")")
	target_path=$(readlink "$fd" || true)
	case "$target_path" in
		*posta-authority-observer-*)
			test $((8#$flags & 3)) -eq 0
			credential_count=$((credential_count + 1))
			;;
	esac
done
test "$credential_count" = 0
credential_root="/proc/$observer_pid/root/run/posta-authority-observer-credential-view"
credential_stage=/run/posta-authority-observer-credentials/authority-observed-closed-v1
credential_gid=$(getent group posta-observer-credentials | cut -d: -f3)
test "$(stat -c %a "$credential_root")" = 550
test "$(stat -c %u "$credential_root")" = 0
test "$(stat -c %g "$credential_root")" = "$credential_gid"
test "$(stat -c '%d:%i' "$credential_root")" = "$(stat -c '%d:%i' "$credential_stage")"
for name in posta-authority-observer-config posta-authority-observer-certificate \
	posta-authority-observer-private-key posta-authority-observer-server-ca; do
	test -f "$credential_root/$name"
	test "$(stat -c %h "$credential_root/$name")" = 1
	test "$(stat -c %u "$credential_root/$name")" = 0
	test "$(stat -c %g "$credential_root/$name")" = "$credential_gid"
	test "$(stat -c %a "$credential_root/$name")" = 440
done
test -f "$credential_root/manifest.json"
test "$(stat -c %a "$credential_root/manifest.json")" = 440
grep -F '"generation":"authority-observed-closed-v1"' \
	"$credential_root/manifest.json" >/dev/null
observer_uid=$(id -u posta-authority-observer)
observer_gid=$(id -g posta-authority-observer)
/usr/bin/nsenter --target "$observer_pid" --mount -- \
	/usr/bin/setpriv --reuid="$observer_uid" --regid="$observer_gid" \
	--groups="$credential_gid" /usr/bin/test -r \
	/run/posta-authority-observer-credential-view/posta-authority-observer-private-key
! /usr/bin/nsenter --target "$observer_pid" --mount -- \
	/usr/bin/setpriv --reuid="$observer_uid" --regid="$observer_gid" \
	--groups="$credential_gid" /usr/bin/chmod 0600 \
	/run/posta-authority-observer-credential-view/posta-authority-observer-private-key
! /usr/bin/nsenter --target "$observer_pid" --mount -- \
	/usr/bin/setpriv --reuid="$observer_uid" --regid="$observer_gid" \
	--groups="$credential_gid" /usr/bin/rm \
	/run/posta-authority-observer-credential-view/posta-authority-observer-private-key
for role in posta-coordinator posta-receiver posta-worker posta-authority-egress-dialer; do
	role_uid=$(id -u "$role")
	role_gid=$(id -g "$role")
	! /usr/bin/setpriv --reuid="$role_uid" --regid="$role_gid" --clear-groups \
		/usr/bin/head -c 1 "$credential_stage/posta-authority-observer-private-key" \
		>/dev/null 2>&1
done
test "$before" = "$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)"
for path in /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db; do
	test ! -e "$path-wal"
	test ! -e "$path-shm"
	test ! -e "$path-journal"
done

attestations_before=$(wc -l < "$fixture/attested")
sleep 6
attestations_after=$(wc -l < "$fixture/attested")
test "$attestations_after" -gt "$attestations_before"
for unit in posta-authority-observed-supervisor posta-coordinator posta-receiver posta-worker posta-authority-observer-credentials posta-authority-observer posta-authority-egress-guard posta-authority-egress-dialer; do
	systemctl is-active --quiet "$unit.service"
done

reset_closed
assert_generation_down

# A same-UID process outside the expected service cgroup is a containment
# breach even when every expected MainPID remains healthy.
contain_external_uid posta-coordinator
contain_external_uid posta-authority-egress-dialer

# Every role, including the isolated observer and sole TCP dialer, is fenced.
for role in posta-coordinator posta-receiver posta-worker posta-authority-observer posta-authority-egress-guard posta-authority-egress-dialer; do
	contain_signal "$role" STOP
	contain_signal "$role" KILL
done
contain_signal posta-authority-observed-supervisor STOP
contain_signal posta-authority-observed-supervisor KILL

# Ruleset drift is detected by the pinned guard before it can become a silent
# widening or leave a stale authority observation running.
start_closed
nft flush set inet posta_authority_egress allowed_v4
assert_generation_down
reset_closed

test "$before" = "$(sha256sum /opt/posta/data/posta.db /var/lib/posta-coordinator/spool.db | sort)"
test "$(wc -l < "$fixture/attested")" -ge 11
echo '{"productionMode":true,"mutualTlsObserved":true,"challengeBound":true,"authorityObserved":true,"leaseRenewed":true,"dynamoObservation":"DYNAMO_OBSERVED_CLOSED","observerUnixOnly":true,"dialerOnlyTcpNetwork":true,"guardNftDriftContained":true,"observerDataDenied":true,"credentialStagingReadOnly":true,"credentialStagingCleaned":true,"credentialFilesPinned":true,"noSecretFds":true,"publicHttpStatus":503,"sourceHashesStable":true,"sqliteSidecarsAbsent":true,"fourRolesContinuouslyFenced":true,"egressRolesContinuouslyFenced":true,"peerSigstopContained":true,"peerSigkillContained":true,"supervisorSigstopContained":true,"supervisorSigkillContained":true,"reconciliationRequired":true,"physicalTableBound":false,"authorityCurrent":false,"authorityHeadVerified":false,"recoveryValidated":false,"production":false,"clean":false,"admission":false,"ack":false,"deletePermitted":false,"send":false,"productionReady":false}'
