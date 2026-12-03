#!/bin/bash
set -euo pipefail

test -f /.dockerenv
test "$(cat /run/posta-recovery-fixture-only)" = disposable-recovery-only
test "$(cat /proc/1/comm)" = systemd
# systemd 252 needs credential bind mounts to propagate through the container's
# /run mount. Docker creates this tmpfs private, so the disposable fixture makes
# it shared before any service credential is materialized.
mount --make-shared /run

runtime=/run/systemd/system
unit=posta-coordinator-recovery-only.service
cleanup() {
	systemctl stop "$unit" >/dev/null 2>&1 || true
	rm -f "$runtime/$unit" "$runtime/$unit.d/fixture.conf"
	rmdir "$runtime/$unit.d" 2>/dev/null || true
	rm -rf /var/lib/posta-recovery /etc/posta/recovery \
		/run/posta-recovery-fixture-observation \
		/run/posta-recovery-fixture-backups
	systemctl daemon-reload
}
diagnose() {
	systemctl status --no-pager "$unit" >&2 || true
	journalctl --no-pager -u "$unit" -n 80 >&2 || true
}
trap cleanup EXIT INT TERM
trap diagnose ERR

groupadd --system posta-recovery
useradd --system --no-create-home --gid posta-recovery posta-recovery
recovery_gid=$(getent group posta-recovery | cut -d: -f3)
install -d -o root -g posta-recovery -m 0550 /var/lib/posta-recovery/candidate
install -d -o posta-recovery -g posta-recovery -m 0700 /var/lib/posta-recovery/workspaces
install -d -o root -g root -m 0700 /etc/posta/recovery
install -d -o posta-recovery -g posta-recovery -m 0700 /run/posta-recovery-fixture-observation
NODE_ENV=test POSTA_RECOVERY_FIXTURE=1 POSTA_RECOVERY_FIXTURE_GID="$recovery_gid" \
	/usr/local/bin/node /app/tests/helpers/prepare-recovery-only-systemd-fixture.mjs

before=$(sha256sum /var/lib/posta-recovery/candidate/* | sort)
cp "/app/infra/aws/candidates/paired/$unit" "$runtime/$unit"
mkdir -p "$runtime/$unit.d"
cat > "$runtime/$unit.d/fixture.conf" <<'EOF'
[Service]
ExecStart=
Environment=POSTA_RECOVERY_FIXTURE=1
ExecStart=/bin/sh /app/tests/linux/run-recovery-only-entrypoint-fixture.sh
EOF
systemctl daemon-reload
systemd-analyze verify "$unit"
test "$(systemctl show -P User "$unit")" = posta-recovery
test "$(systemctl show -P Group "$unit")" = posta-recovery
test "$(systemctl show -P PrivateNetwork "$unit")" = yes
test "$(systemctl show -P ProtectSystem "$unit")" = strict
test "$(systemctl show -P NoNewPrivileges "$unit")" = yes
test "$(systemctl show -P Restart "$unit")" = no

systemctl start "$unit"
test "$(systemctl show -P Result "$unit")" = success
test -s /run/posta-recovery-fixture-observation/credential.stat
after=$(sha256sum /var/lib/posta-recovery/candidate/* | sort)
test "$before" = "$after"
workspace_count=$(find /var/lib/posta-recovery/workspaces -mindepth 1 -maxdepth 1 -type d | wc -l)
test "$workspace_count" -eq 1
workspace=$(find /var/lib/posta-recovery/workspaces -mindepth 1 -maxdepth 1 -type d)
test "$(stat -c %U "$workspace")" = posta-recovery
test "$(stat -c %a "$workspace")" = 700
test "$(stat -c %a "$workspace/reconciliation.required")" = 400
test "$(cat "$workspace/reconciliation.required")" = POSTA_RECOVERY_RECONCILIATION_REQUIRED_V1

chmod 0460 /var/lib/posta-recovery/candidate/spool.sqlite
if systemctl start "$unit"; then
	echo "recovery-only accepted a group-writable source" >&2
	exit 1
fi
test "$(systemctl show -P Result "$unit")" = exit-code
test "$before" = "$(sha256sum /var/lib/posta-recovery/candidate/* | sort)"

echo '{"copyInventoried":true,"credentialReadOnly":true,"sourceUnchanged":true,"network":false,"replay":false,"admission":false,"ack":false,"delete":false,"send":false,"productionReady":false}'
