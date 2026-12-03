#!/bin/bash
set -Eeuo pipefail

test -f /.dockerenv
test "$(cat /proc/1/comm)" = systemd

fqdn=autoridade-posta.rhcursos.com.br
address_a=8.8.8.8
address_b=1.1.1.1
private_address=10.10.10.10
imds_address=169.254.169.254
unit=posta-authority-egress-live.service
runtime=/run/systemd/system
release=/opt/posta-authority-egress-live
work=/run/posta-authority-egress-live
guard="$release/posta-authority-egress-guard.py"
probe=/app/tests/linux/authority-egress-live-probe.py
monitor=/app/tests/linux/authority-egress-live-monitor.py
server_pid=
monitor_pid=
hold_pid=

cleanup() {
	if test -n "$monitor_pid"; then
		kill "$monitor_pid" >/dev/null 2>&1 || true
		wait "$monitor_pid" >/dev/null 2>&1 || true
	fi
	if test -n "$hold_pid"; then
		kill "$hold_pid" >/dev/null 2>&1 || true
		wait "$hold_pid" >/dev/null 2>&1 || true
	fi
	systemctl stop "$unit" >/dev/null 2>&1 || true
	if test -x /usr/bin/python3 && test -f "$guard"; then
		env -i NODE_ENV=production PATH=/usr/sbin:/usr/bin:/bin \
			/usr/bin/python3 -I -B "$guard" --cleanup >/dev/null 2>&1 || true
	fi
	if test -n "$server_pid"; then
		kill "$server_pid" >/dev/null 2>&1 || true
		wait "$server_pid" >/dev/null 2>&1 || true
	fi
	test ! -f "$work/hosts.base" || cp "$work/hosts.base" /etc/hosts
	rm -f "$runtime/$unit" /etc/posta/authority-egress.json
	rm -rf "$release" "$work" /run/posta-authority-egress
	for address in "$address_a" "$address_b" "$private_address" "$imds_address"; do
		ip address del "$address/32" dev lo >/dev/null 2>&1 || true
	done
	systemctl daemon-reload >/dev/null 2>&1 || true
}
diagnose() {
	systemctl status --no-pager "$unit" >&2 || true
	journalctl --no-pager -u "$unit" -n 120 >&2 || true
	nft list table inet posta_authority_egress >&2 || true
}
trap cleanup EXIT INT TERM
trap diagnose ERR

install -d -o root -g root -m 0755 "$release" "$work" /etc/posta
install -o root -g root -m 0555 \
	/app/scripts/posta-authority-egress-guard.py "$guard"
cp /etc/hosts "$work/hosts.base"

getent group posta-channel >/dev/null || groupadd --system posta-channel
id posta-authority-egress-dialer >/dev/null 2>&1 || \
	useradd --system --no-create-home --gid posta-channel posta-authority-egress-dialer
dialer_uid=$(id -u posta-authority-egress-dialer)
install -d -o posta-authority-egress-dialer -g posta-channel -m 0700 "$work/hold"

for address in "$address_a" "$address_b" "$private_address" "$imds_address"; do
	ip address add "$address/32" dev lo
done
/usr/bin/python3 "$probe" serve --ready "$work/server.ready" &
server_pid=$!
for _ in $(seq 1 100); do
	test -f "$work/server.ready" && break
	! kill -0 "$server_pid" 2>/dev/null && exit 1
	sleep 0.05
done
test -f "$work/server.ready"

cat >"$runtime/$unit" <<EOF
[Unit]
Description=Posta isolated authority egress live fixture
After=systemd-resolved.service
Requires=systemd-resolved.service

[Service]
Type=notify
NotifyAccess=main
WatchdogSec=30s
User=root
Group=root
Environment=NODE_ENV=production
ExecStart=/usr/bin/python3 -I -B $guard
RuntimeDirectory=posta-authority-egress
RuntimeDirectoryMode=0755
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=CAP_NET_ADMIN
AmbientCapabilities=
ProtectSystem=strict
ReadOnlyPaths=$release /etc/posta/authority-egress.json /run/systemd/resolve
ReadWritePaths=/run/posta-authority-egress
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=no
RestrictAddressFamilies=AF_UNIX AF_NETLINK
ProtectControlGroups=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
KillMode=control-group
Restart=no
TimeoutStartSec=30s
TimeoutStopSec=10s
EOF
systemctl daemon-reload
systemctl start systemd-resolved.service

set_dns() {
	cp "$work/hosts.base" /etc/hosts
	printf '%s %s\n' "$1" "$fqdn" >> /etc/hosts
	resolvectl flush-caches
}
wait_dns() {
	expected=$1
	for _ in $(seq 1 160); do
		if test "$(resolvectl query --legend=no --type=A "$fqdn" 2>/dev/null || true)" = \
			"$fqdn IN A $expected"; then return; fi
		sleep 0.05
	done
	return 1
}
write_config() {
	printf '%s\n' \
		'{"elementTtlSeconds":15,"fqdn":"autoridade-posta.rhcursos.com.br","port":443,"refreshSeconds":5,"version":1}' \
		> /etc/posta/authority-egress.json
	chown root:root /etc/posta/authority-egress.json
	chmod 0644 /etc/posta/authority-egress.json
}
wait_state() {
	expected=$1
	for _ in $(seq 1 160); do
		if EXPECTED="$expected" /usr/bin/python3 - <<'PY'
import json
import os
from pathlib import Path
path = Path('/run/posta-authority-egress/allowlist.json')
if not path.exists():
    raise SystemExit(1)
value = json.loads(path.read_bytes())
raise SystemExit(0 if value.get('addresses') == [os.environ['EXPECTED']] else 1)
PY
		then return; fi
		sleep 0.05
	done
	return 1
}
probe_as_dialer() {
	runuser -u posta-authority-egress-dialer -- \
		/usr/bin/python3 "$probe" probe --host "$1" --port "$2" --expect "$3"
}
verify_ruleset() {
	EXPECTED="$1" UID_VALUE="$dialer_uid" /usr/bin/python3 - <<'PY'
import importlib.util
import os
spec = importlib.util.spec_from_file_location('live_guard', '/opt/posta-authority-egress-live/posta-authority-egress-guard.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
addresses = () if not os.environ['EXPECTED'] else (os.environ['EXPECTED'],)
assert module.observe_ruleset(int(os.environ['UID_VALUE']), addresses, 15)
PY
}

write_config
set_dns "$address_a"
wait_dns "$address_a"
systemctl start "$unit"
systemctl is-active --quiet "$unit"
wait_state "$address_a"
verify_ruleset "$address_a"
/usr/bin/python3 - <<'PY'
import json
import time
from pathlib import Path
value = json.loads(Path('/run/posta-authority-egress/allowlist.json').read_bytes())
assert value['elementTtlSeconds'] == 15
assert value['expiresMonotonicNs'] - value['refreshedMonotonicNs'] == 15_000_000_000
remaining = value['expiresMonotonicNs'] - time.monotonic_ns()
assert 0 < remaining <= 15_000_000_000
PY
probe_as_dialer "$address_a" 443 allow
probe_as_dialer "$address_b" 443 deny
probe_as_dialer "$address_a" 444 deny
probe_as_dialer "$private_address" 443 deny
probe_as_dialer "$imds_address" 443 deny

runuser -u posta-authority-egress-dialer -- \
	/usr/bin/python3 "$probe" hold --host "$address_a" --port 443 \
	--ready "$work/hold/rotation.ready" --proceed "$work/hold/rotation.proceed" \
	--result "$work/hold/rotation.result" &
hold_pid=$!
for _ in $(seq 1 100); do
	test -f "$work/hold/rotation.ready" && break
	sleep 0.02
done
test -f "$work/hold/rotation.ready"

/usr/bin/python3 "$monitor" \
	--output "$work/rotation.json" --ready "$work/monitor.ready" --seconds 8 &
monitor_pid=$!
for _ in $(seq 1 100); do
	test -f "$work/monitor.ready" && break
	sleep 0.02
done
test -f "$work/monitor.ready"
set_dns "$address_b"
wait_dns "$address_b"
wait_state "$address_b"
verify_ruleset "$address_b"
touch "$work/hold/rotation.proceed"
chown posta-authority-egress-dialer:posta-channel "$work/hold/rotation.proceed"
wait "$hold_pid"
hold_pid=
test "$(cat "$work/hold/rotation.result")" = denied
wait "$monitor_pid"
monitor_pid=
A="$address_a" B="$address_b" ROTATION="$work/rotation.json" /usr/bin/python3 - <<'PY'
import json
import os
from pathlib import Path
snapshots = json.loads(Path(os.environ['ROTATION']).read_bytes())
a = [os.environ['A']]
b = [os.environ['B']]
assert a in snapshots and b in snapshots
assert all(snapshot in (a, b) for snapshot in snapshots)
assert all(not ({os.environ['A'], os.environ['B']} <= set(snapshot)) for snapshot in snapshots)
PY
probe_as_dialer "$address_a" 443 deny
probe_as_dialer "$address_b" 443 allow

previous_expiry=$(/usr/bin/python3 - <<'PY'
import json
from pathlib import Path
print(json.loads(Path('/run/posta-authority-egress/allowlist.json').read_bytes())['expiresMonotonicNs'])
PY
)
set_dns "$private_address"
for _ in $(seq 1 200); do
	systemctl is-failed --quiet "$unit" && break
	sleep 0.05
done
systemctl is-failed --quiet "$unit"
test ! -e /run/posta-authority-egress/allowlist.json
verify_ruleset ""
probe_as_dialer "$address_b" 443 deny
PREVIOUS_EXPIRY="$previous_expiry" /usr/bin/python3 - <<'PY'
import os
import time
expiry = int(os.environ['PREVIOUS_EXPIRY'])
assert time.monotonic_ns() < expiry
PY

systemctl reset-failed "$unit"
set_dns "$address_a"
wait_dns "$address_a"
systemctl start "$unit"
wait_state "$address_a"
runuser -u posta-authority-egress-dialer -- \
	/usr/bin/python3 "$probe" hold --host "$address_a" --port 443 \
	--ready "$work/hold/expiry.ready" --proceed "$work/hold/expiry.proceed" \
	--result "$work/hold/expiry.result" &
hold_pid=$!
for _ in $(seq 1 100); do
	test -f "$work/hold/expiry.ready" && break
	sleep 0.02
done
test -f "$work/hold/expiry.ready"
guard_pid=$(systemctl show -P MainPID "$unit")
test "$guard_pid" -gt 1
kill -STOP "$guard_pid"
sleep 16
verify_ruleset ""
probe_as_dialer "$address_a" 443 deny
touch "$work/hold/expiry.proceed"
chown posta-authority-egress-dialer:posta-channel "$work/hold/expiry.proceed"
wait "$hold_pid"
hold_pid=
test "$(cat "$work/hold/expiry.result")" = denied
/usr/bin/python3 - <<'PY'
import json
import time
from pathlib import Path
value = json.loads(Path('/run/posta-authority-egress/allowlist.json').read_bytes())
assert value['expiresMonotonicNs'] < time.monotonic_ns()
PY
kill -CONT "$guard_pid"
kill -TERM "$guard_pid"
for _ in $(seq 1 100); do
	! systemctl is-active --quiet "$unit" && break
	sleep 0.05
done
! systemctl is-active --quiet "$unit"
verify_ruleset ""
probe_as_dialer "$address_a" 443 deny

env -i NODE_ENV=production PATH=/usr/sbin:/usr/bin:/bin \
	/usr/bin/python3 -I -B "$guard" --cleanup
! nft list table inet posta_authority_egress >/dev/null 2>&1

printf '%s\n' \
	'{"leaseLocal":true,"rotationWithoutOverlap":true,"establishedFlowDenied":true,"oldAddressDenied":true,"newAddressAllowed":true,"wrongPortDenied":true,"nonAllowlistedDenied":true,"privateDenied":true,"imdsDenied":true,"invalidRefreshDidNotExtend":true,"expiryDenied":true,"guardStopDenied":true,"cleanupComplete":true}'
