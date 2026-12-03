#!/bin/bash
set -euo pipefail

test -f /.dockerenv
test "$(cat /proc/1/comm)" = systemd
test "$(cat /run/posta-authority-broker-fixture-only)" = disposable-authority-broker-systemd
mount --make-shared /run
test -x /opt/posta/node22/bin/node
test "$(/opt/posta/node22/bin/node --version)" = "${POSTA_NODE22_VERSION:?}"

runtime=/etc/systemd/system
credentials=/etc/posta/intake
fixture=/run/posta-authority-broker-fixture
node_unit=posta-intake-coordinator.service
broker_service=posta-intake-authority-broker.service
broker_socket=posta-intake-authority-broker.socket
writer_service=posta-intake-authority-broker-writer.service
writer_socket=posta-intake-authority-broker-writer.socket
units=("$node_unit" "$broker_service" "$broker_socket" "$writer_service" "$writer_socket")
users=(posta-intake-coordinator posta-intake-authority-broker posta-intake-authority)
groups=(posta-intake-coordinator posta-intake-authority-broker posta-intake-authority)

diagnose() {
	for unit in "${units[@]}"; do
		systemctl status --no-pager "$unit" >&2 || true
		journalctl --no-pager -u "$unit" -n 80 >&2 || true
	done
}

best_effort_cleanup() {
	set +e
	systemctl stop "$node_unit" "$broker_service" "$writer_service" "$broker_socket" "$writer_socket" >/dev/null 2>&1
	systemctl kill --kill-whom=all --signal=KILL "$node_unit" "$broker_service" "$writer_service" >/dev/null 2>&1
	rm -f "${units[@]/#/$runtime/}"
	rm -rf "$credentials" "$fixture" /run/posta-authority-broker-node22-fixture \
		/run/posta-intake-authority-broker /run/posta-intake-authority \
		/var/lib/posta-intake-authority-broker /var/lib/posta-intake-authority
	rm -f /opt/posta/libexec/posta_intake_authority_broker.py \
		/opt/posta/libexec/posta-intake-authority-broker-service.py \
		/opt/posta/libexec/posta_intake_authority_unix.py \
		/opt/posta/libexec/posta-intake-authority-broker-writer-service.py \
		/opt/posta/libexec/operational-authority-broker-client.mjs \
		/opt/posta/libexec/strict-json.mjs \
		/opt/posta/libexec/posta-authority-broker-peer.py \
		/opt/posta/fixture/authority-broker-node22-probe.mjs
	systemctl daemon-reload >/dev/null 2>&1
	systemctl reset-failed >/dev/null 2>&1
	for user in "${users[@]}"; do userdel "$user" >/dev/null 2>&1; done
	for group in "${groups[@]}"; do groupdel "$group" >/dev/null 2>&1; done
	set -e
}

on_exit() {
	rc=$?
	if test "$rc" -ne 0; then diagnose; fi
	best_effort_cleanup
	exit "$rc"
}
trap on_exit EXIT INT TERM

groupadd --system posta-intake-coordinator
useradd --system --no-create-home --gid posta-intake-coordinator posta-intake-coordinator
groupadd --system posta-intake-authority-broker
groupadd --system posta-intake-authority
useradd --system --no-create-home --gid posta-intake-authority-broker \
	--groups posta-intake-authority posta-intake-authority-broker
useradd --system --no-create-home --gid posta-intake-authority posta-intake-authority

coordinator_uid=$(id -u posta-intake-coordinator)
broker_uid=$(id -u posta-intake-authority-broker)
writer_uid=$(id -u posta-intake-authority)

install -d -o root -g root -m 0755 /opt/posta /opt/posta/libexec /opt/posta/fixture
install -o root -g root -m 0444 \
	/app/scripts/posta_intake_authority_broker.py \
	/opt/posta/libexec/posta_intake_authority_broker.py
install -o root -g root -m 0444 \
	/app/scripts/posta-intake-authority-broker-service.py \
	/opt/posta/libexec/posta-intake-authority-broker-service.py
install -o root -g root -m 0444 \
	/app/scripts/posta_intake_authority_unix.py \
	/opt/posta/libexec/posta_intake_authority_unix.py
install -o root -g root -m 0444 \
	/app/scripts/posta-intake-authority-broker-writer-service.py \
	/opt/posta/libexec/posta-intake-authority-broker-writer-service.py
install -o root -g root -m 0444 \
	/app/server/intake/operational-authority-broker-client.mjs \
	/opt/posta/libexec/operational-authority-broker-client.mjs
install -o root -g root -m 0444 \
	/app/server/intake/strict-json.mjs \
	/opt/posta/libexec/strict-json.mjs
install -o root -g root -m 0444 \
	/app/scripts/posta-authority-broker-peer.py \
	/opt/posta/libexec/posta-authority-broker-peer.py
install -o root -g root -m 0444 \
	/app/tests/linux/authority-broker-node22-probe.mjs \
	/opt/posta/fixture/authority-broker-node22-probe.mjs

for unit in "$broker_service" "$broker_socket" "$writer_service" "$writer_socket"; do
	install -o root -g root -m 0444 "/app/infra/aws/candidates/paired/$unit" "$runtime/$unit"
done

install -d -o root -g root -m 0700 "$credentials"
install -d -o root -g posta-intake-coordinator -m 0750 "$fixture"
install -d -o posta-intake-authority -g posta-intake-authority -m 0700 \
	/var/lib/posta-intake-authority

COORDINATOR_UID="$coordinator_uid" BROKER_UID="$broker_uid" WRITER_UID="$writer_uid" \
	/usr/bin/python3 - <<'PY'
import hashlib
import json
import os
from pathlib import Path

credentials = Path('/etc/posta/intake')
protocol = 'POSTA_INTAKE_AUTHORITY_BROKER_CLOSED_V1'
authority_protocol = 'POSTA_INTAKE_AUTHORITY_UNIX_CLOSED_V1'
coordinator = int(os.environ['COORDINATOR_UID'])
broker = int(os.environ['BROKER_UID'])
writer = int(os.environ['WRITER_UID'])

def write(name, value):
    path = credentials / name
    if isinstance(value, dict):
        data = (json.dumps(value, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
    else:
        data = value
    path.write_bytes(data)
    path.chmod(0o400)

broker_anchor = {
    'protocol': protocol,
    'installationId': 'fixture-installation',
    'storeId': 'fixture-store',
    'generationId': 'fixture-generation',
    'epochId': 'fixture-epoch',
    'coordinatorUid': coordinator,
    'brokerUid': broker,
    'writerUid': writer,
    'brokerSocketPath': '/run/posta-intake-authority-broker/control.sock',
    'writerSocketPath': '/run/posta-intake-authority/fence.sock',
}
writer_anchor = {
    'protocol': authority_protocol,
    'installationId': 'fixture-installation',
    'storeId': 'fixture-store',
    'generationId': 'fixture-generation',
    'epochId': 'fixture-epoch',
    'headPosition': '0',
    'headCommitment': 'a' * 64,
    'clientUid': broker,
    'serverUid': writer,
    'databasePath': '/var/lib/posta-intake-authority/authority.sqlite',
    'socketPath': '/run/posta-intake-authority/fence.sock',
}
write('posta-intake-authority-broker-config.json', broker_anchor)
write('posta-intake-authority-broker-client-config.json', broker_anchor)
write('posta-intake-authority-broker-writer-config.json', writer_anchor)
write('posta-intake-authority-broker-key', b'b' * 32)
write('posta-intake-authority-broker-client-key', b'b' * 32)
write('posta-intake-authority-broker-ledger-key', b'l' * 32)
write('posta-intake-authority-broker-writer-key', b'w' * 32)

files = {
    'brokerSourceSha256': '/opt/posta/libexec/posta_intake_authority_broker.py',
    'brokerEntrypointSha256': '/opt/posta/libexec/posta-intake-authority-broker-service.py',
    'authoritySourceSha256': '/opt/posta/libexec/posta_intake_authority_unix.py',
    'authorityEntrypointSha256': '/opt/posta/libexec/posta-intake-authority-broker-writer-service.py',
    'brokerServiceSha256': '/etc/systemd/system/posta-intake-authority-broker.service',
    'writerServiceSha256': '/etc/systemd/system/posta-intake-authority-broker-writer.service',
    'brokerSocketSha256': '/etc/systemd/system/posta-intake-authority-broker.socket',
    'writerSocketSha256': '/etc/systemd/system/posta-intake-authority-broker-writer.socket',
}
pin = {'protocol': 'POSTA_INTAKE_AUTHORITY_BROKER_SOURCE_PIN_V1'}
for field, path in files.items():
    pin[field] = hashlib.sha256(Path(path).read_bytes()).hexdigest()
write('posta-intake-authority-broker-source-pin.json', pin)

source = Path('/opt/posta/libexec/posta_intake_authority_broker.py')
digest = hashlib.sha256(source.read_bytes()).hexdigest()
write('posta-intake-authority-broker-source-sha256', f'{digest}  {source}\n'.encode('ascii'))
peer = Path('/opt/posta/libexec/posta-authority-broker-peer.py')
write('posta-intake-authority-broker-peer-sha256', hashlib.sha256(peer.read_bytes()).hexdigest().encode('ascii'))
PY

cat > "$runtime/$node_unit" <<'EOF'
[Unit]
Description=Disposable Node 22 CLOSED broker peer proof
Requires=posta-intake-authority-broker.service
After=posta-intake-authority-broker.service

[Service]
Type=oneshot
RemainAfterExit=yes
User=posta-intake-coordinator
Group=posta-intake-coordinator
Environment=NODE_ENV=production
Environment=POSTA_INTAKE_ROLE=coordinator
Environment=POSTA_INTAKE_AUTHORITY_BROKER_CLIENT=1
UnsetEnvironment=AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE AWS_CONFIG_FILE AWS_SHARED_CREDENTIALS_FILE AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN AWS_ROLE_SESSION_NAME SES_CONFIGURATION_SET SES_SNS_TOPIC_ARN SQS_QUEUE_URL SEND_ENABLED TEST_SEND_ENABLED EMAIL_PROVIDER NODE_OPTIONS NODE_PATH PYTHONPATH PYTHONHOME PYTHONINSPECT PYTHONWARNINGS PYTHONSTARTUP HOME BASH_ENV ENV
LoadCredential=posta-intake-authority-broker-config:/etc/posta/intake/posta-intake-authority-broker-client-config.json
LoadCredential=posta-intake-authority-broker-key:/etc/posta/intake/posta-intake-authority-broker-client-key
LoadCredential=posta-intake-authority-broker-peer-sha256:/etc/posta/intake/posta-intake-authority-broker-peer-sha256
RuntimeDirectory=posta-authority-broker-node22-fixture
RuntimeDirectoryMode=0700
ExecStart=/opt/posta/node22/bin/node /opt/posta/fixture/authority-broker-node22-probe.mjs
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
RestrictAddressFamilies=AF_UNIX
ReadOnlyPaths=/opt/posta/node22/bin/node /opt/posta/fixture/authority-broker-node22-probe.mjs
ReadOnlyPaths=/opt/posta/libexec/operational-authority-broker-client.mjs /opt/posta/libexec/strict-json.mjs /opt/posta/libexec/posta-authority-broker-peer.py
ProtectControlGroups=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
KillMode=control-group
Restart=no
TimeoutStartSec=10s
TimeoutStopSec=5s
EOF
chmod 0444 "$runtime/$node_unit"

systemctl daemon-reload
systemd-analyze verify "${units[@]}"

systemctl start "$writer_socket" "$writer_service" "$broker_socket" "$broker_service"
test "$(systemctl show -P ActiveState "$writer_service")" = active
test "$(systemctl show -P ActiveState "$broker_service")" = active
writer_pid=$(systemctl show -P MainPID "$writer_service")
broker_pid=$(systemctl show -P MainPID "$broker_service")
test "$writer_pid" -gt 1
test "$broker_pid" -gt 1
for service_pid in "$writer_pid" "$broker_pid"; do
	fd3_type=
	for _ in $(seq 1 100); do
		fd3_type=$(stat -Lc %F "/proc/$service_pid/fd/3" 2>/dev/null || true)
		test "$fd3_type" = socket && break
		sleep 0.02
	done
	test "$fd3_type" = socket
done
test "$(systemctl show -P MainPID "$broker_service")" = "$broker_pid"
test "$(systemctl show -P MainPID "$writer_service")" = "$writer_pid"

for spec in \
	"$writer_pid:posta-intake-authority-broker-writer.service:posta-intake-authority-config" \
	"$writer_pid:posta-intake-authority-broker-writer.service:posta-intake-authority-key" \
	"$broker_pid:posta-intake-authority-broker.service:posta-intake-authority-broker-config" \
	"$broker_pid:posta-intake-authority-broker.service:posta-intake-authority-broker-key" \
	"$broker_pid:posta-intake-authority-broker.service:posta-intake-authority-broker-ledger-key"; do
	IFS=: read -r pid service name <<<"$spec"
	path="/proc/$pid/root/run/credentials/$service/$name"
	test -f "$path"
	test "$(stat -c %a "$path")" = 400
done

run_node_phase() {
	phase=$1
	printf '%s\n' "$phase" > "$fixture/phase"
	chmod 0444 "$fixture/phase"
	systemctl reset-failed "$node_unit" >/dev/null 2>&1 || true
	systemctl start "$node_unit"
	test "$(systemctl show -P Result "$node_unit")" = success
	test -s "/run/posta-authority-broker-node22-fixture/$phase.json"
	cp "/run/posta-authority-broker-node22-fixture/$phase.json" "$fixture/$phase.json"
	systemctl stop "$node_unit"
}

run_node_phase happy
/opt/posta/node22/bin/node -e '
const fs = require("fs");
const value = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
if(value.phase!=="happy"||!value.reserveConfirmed||!value.confirmConfirmed||!value.frameCredentialsAuthenticated)process.exit(1);
for(const name of ["authorityCurrent","authorityHeadVerified","recoveryValidated","admission","ack","deletePermitted","retryPermitted","send","productionReady"])if(value[name]!==false)process.exit(1);
' "$fixture/happy.json"
release_runtime_eligible=$(/opt/posta/node22/bin/node -e '
const fs=require("fs");
process.stdout.write(String(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).releaseRuntimeEligible));
' "$fixture/happy.json")
test "$release_runtime_eligible" = true

systemctl kill --kill-whom=main --signal=STOP "$writer_service"
for _ in $(seq 1 40); do
	writer_state=$(awk '/^State:/ {print $2}' "/proc/$writer_pid/status")
	test "$writer_state" = T && break
	sleep 0.025
done
test "$writer_state" = T
run_node_phase timeout
/opt/posta/node22/bin/node -e '
const fs=require("fs");
const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
if(value.phase!=="timeout"||!value.transportUnknown||!value.uncertainLatched||!value.redispatchBlocked||!value.timeoutBeforeDispatch||value.frameCredentialsAuthenticated!==false)process.exit(1);
for(const name of ["authorityCurrent","authorityHeadVerified","recoveryValidated","admission","ack","deletePermitted","retryPermitted","send","productionReady"])if(value[name]!==false)process.exit(1);
' "$fixture/timeout.json"

systemctl kill --kill-whom=main --signal=CONT "$writer_service"
sleep 0.1
test "$(sqlite3 /var/lib/posta-intake-authority/authority.sqlite \
	"SELECT count(*) FROM operations WHERE operation_id='lost-response-operation';")" = 0

old_broker_pid=$broker_pid
systemctl stop "$broker_service"
test "$(systemctl show -P MainPID "$broker_service")" = 0
systemctl start "$broker_service"
broker_pid=$(systemctl show -P MainPID "$broker_service")
test "$broker_pid" -gt 1
test "$broker_pid" != "$old_broker_pid"
run_node_phase observe
/opt/posta/node22/bin/node -e '
const fs=require("fs");
const value=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
if(value.phase!=="observe"||!value.explicitObserve||value.observedRemoteState!=="ABSENT"||!value.absenceRemainsClosed||!value.frameCredentialsAuthenticated)process.exit(1);
for(const name of ["authorityCurrent","authorityHeadVerified","recoveryValidated","admission","ack","deletePermitted","retryPermitted","send","productionReady"])if(value[name]!==false)process.exit(1);
' "$fixture/observe.json"

test -s /var/lib/posta-intake-authority-broker/pending-ledger.json
LEDGER=/var/lib/posta-intake-authority-broker/pending-ledger.json /usr/bin/python3 - <<'PY'
import json
import os
from pathlib import Path
ledger = json.loads(Path(os.environ['LEDGER']).read_text(encoding='ascii'))
entries = ledger['body']['entries']
lost = next(entry for entry in entries if entry['request']['operationId'] == 'lost-response-operation')
assert lost['phase'] == 'UNCERTAIN'
assert lost['response']['remoteState'] == 'ABSENT'
assert lost['response']['reason'] == 'OPERATION_ABSENT'
PY
test "$(sqlite3 /var/lib/posta-intake-authority/authority.sqlite 'SELECT count(*) FROM operations;')" = 1
test "$(sqlite3 /var/lib/posta-intake-authority/authority.sqlite \
	"SELECT state FROM operations WHERE operation_id='functional-operation';")" = CONFIRMED

broker_peer=$(POSTA_AUTHORITY_BROKER_SOCKET_PROBE=1 \
	setpriv --reuid="$coordinator_uid" --regid="$(id -g posta-intake-coordinator)" --clear-groups \
	/usr/bin/python3 -I -B /app/tests/linux/authority-broker-socket-activation-probe.py \
	/run/posta-intake-authority-broker/control.sock "$coordinator_uid")
writer_peer=$(POSTA_AUTHORITY_BROKER_SOCKET_PROBE=1 \
	setpriv --reuid="$broker_uid" --regid="$(id -g posta-intake-authority-broker)" --clear-groups \
	/usr/bin/python3 -I -B /app/tests/linux/authority-broker-socket-activation-probe.py \
	/run/posta-intake-authority/fence.sock "$broker_uid")
BROKER_PEER="$broker_peer" WRITER_PEER="$writer_peer" \
	BROKER_UID="$broker_uid" WRITER_UID="$writer_uid" /usr/bin/python3 - <<'PY'
import json
import os
broker = json.loads(os.environ['BROKER_PEER'])
writer = json.loads(os.environ['WRITER_PEER'])
assert broker['pid'] == 1 and broker['uid'] == 0
assert writer['pid'] == 1 and writer['uid'] == 0
assert broker['uid'] != int(os.environ['BROKER_UID'])
assert writer['uid'] != int(os.environ['WRITER_UID'])
PY

systemctl stop "$node_unit" "$broker_service" "$writer_service" "$broker_socket" "$writer_socket"
for unit in "$node_unit" "$broker_service" "$writer_service"; do
	test "$(systemctl show -P MainPID "$unit")" = 0
	test "$(systemctl show -P ControlPID "$unit")" = 0
done
test ! -S /run/posta-intake-authority-broker/control.sock
test ! -S /run/posta-intake-authority/fence.sock

for uid in "$coordinator_uid" "$broker_uid" "$writer_uid"; do
	test -z "$(awk -v uid="$uid" '/^Uid:/ && $2 == uid {print FILENAME}' /proc/[0-9]*/status 2>/dev/null || true)"
done

rm -f "${units[@]/#/$runtime/}"
rm -rf "$credentials" "$fixture" /run/posta-authority-broker-node22-fixture \
	/run/posta-intake-authority-broker /run/posta-intake-authority \
	/var/lib/posta-intake-authority-broker /var/lib/posta-intake-authority
rm -f /opt/posta/libexec/posta_intake_authority_broker.py \
	/opt/posta/libexec/posta-intake-authority-broker-service.py \
	/opt/posta/libexec/posta_intake_authority_unix.py \
	/opt/posta/libexec/posta-intake-authority-broker-writer-service.py \
	/opt/posta/libexec/operational-authority-broker-client.mjs \
	/opt/posta/libexec/strict-json.mjs \
	/opt/posta/libexec/posta-authority-broker-peer.py \
	/opt/posta/fixture/authority-broker-node22-probe.mjs
systemctl daemon-reload
systemctl reset-failed
for unit in "${units[@]}"; do test "$(systemctl show -P LoadState "$unit")" = not-found; done
for user in "${users[@]}"; do
	userdel "$user"
	! getent passwd "$user" >/dev/null
done
for group in "${groups[@]}"; do
	if getent group "$group" >/dev/null; then groupdel "$group"; fi
	! getent group "$group" >/dev/null
done

trap - EXIT INT TERM
printf '{"node22":true,"nodeVersion":"%s","releaseRuntimeEligible":%s,"brokerFd3SocketActivation":true,"writerFd3SocketActivation":true,"loadCredential":true,"writerCredentialPathCompatible":true,"writerSuccessorStarted":true,"listenerSoPeercredObserved":true,"brokerListenerPeerPid":1,"brokerListenerPeerUid":0,"writerListenerPeerPid":1,"writerListenerPeerUid":0,"listenerPeerMatchesServiceUid":false,"frameCredentialsAuthenticated":true,"reserveConfirmed":true,"confirmConfirmed":true,"transportUnknownLatched":true,"timeoutBeforeDispatch":true,"coldBrokerRestart":true,"explicitObserve":true,"observedRemoteState":"ABSENT","uncertainLedgerPreserved":true,"timeoutRestartObserveValidated":true,"authorityCurrent":false,"authorityHeadVerified":false,"recoveryValidated":false,"admission":false,"ack":false,"deletePermitted":false,"retryPermitted":false,"send":false,"productionReady":false,"processesClosed":true,"cleanupProven":true}\n' "$POSTA_NODE22_VERSION" "$release_runtime_eligible"
