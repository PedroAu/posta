#!/bin/sh
set -eu

# Disposable Linux/systemd fixture. It installs no Posta runtime and verifies
# that a negative preflight prevents the supervisor transaction from starting.
[ "$(id -u)" -eq 0 ]
[ "$(cat /proc/1/comm)" = systemd ]

runtime=/run/systemd/system
cleanup() {
	systemctl stop posta-coordinator-supervisor.service system-posta.slice >/dev/null 2>&1 || true
	rm -f "$runtime/posta-mediator-preflight.service" \
		"$runtime/posta-coordinator-supervisor.service" \
		"$runtime/system-posta.slice" \
		"$runtime/posta-mediator-preflight.service.d/fixture.conf" \
		"$runtime/posta-coordinator-supervisor.service.d/fixture.conf"
	rmdir "$runtime/posta-mediator-preflight.service.d" \
		"$runtime/posta-coordinator-supervisor.service.d" 2>/dev/null || true
	systemctl daemon-reload
}
trap cleanup EXIT INT TERM

cp infra/aws/candidates/paired/posta-mediator-preflight.service "$runtime/posta-mediator-preflight.service"
cp infra/aws/candidates/paired/posta-coordinator-supervisor.service "$runtime/posta-coordinator-supervisor.service"
cp infra/aws/candidates/paired/system-posta.slice "$runtime/system-posta.slice"
mkdir -p /run/systemd/system/posta-mediator-preflight.service.d
cat > /run/systemd/system/posta-mediator-preflight.service.d/fixture.conf <<'EOF'
[Service]
User=root
Group=root
ExecStart=
ExecStart=/bin/false
LoadCredentialEncrypted=
LoadCredential=
EOF
mkdir -p /run/systemd/system/posta-coordinator-supervisor.service.d
cat > /run/systemd/system/posta-coordinator-supervisor.service.d/fixture.conf <<'EOF'
[Service]
Type=simple
ExecStart=
ExecStart=/bin/sleep infinity
EOF
systemctl daemon-reload

if systemctl start posta-coordinator-supervisor.service; then
	echo "negative preflight unexpectedly started supervisor" >&2
	exit 1
fi
[ "$(systemctl show -p MainPID --value posta-coordinator-supervisor.service)" = 0 ]
for role in posta-coordinator.service posta-receiver.service posta-worker.service; do
	! systemctl is-active --quiet "$role"
done
slice_path=/sys/fs/cgroup/system.slice/system-posta.slice
[ ! -e "$slice_path/cgroup.procs" ] || [ ! -s "$slice_path/cgroup.procs" ]
echo '{"canonicalUnavailableObserved":true,"mediatorIdentityProved":false,"mutualTlsProved":false,"challengeProved":false,"supervisorMainPID":0,"roles":"absent","admission":false,"ack":false,"send":false}'
