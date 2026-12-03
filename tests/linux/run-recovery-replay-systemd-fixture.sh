#!/bin/bash
set -euo pipefail

test -f /.dockerenv
test "$(cat /run/posta-recovery-replay-fixture-only)" = disposable-recovery-replay-only
test "$(cat /proc/1/comm)" = systemd
mount --make-shared /run

runtime=/run/systemd/system
unit=posta-coordinator-recovery-replay-only.service
cleanup() {
	systemctl stop "$unit" >/dev/null 2>&1 || true
	rm -f "$runtime/$unit" "$runtime/$unit.d/fixture.conf"
	rmdir "$runtime/$unit.d" 2>/dev/null || true
	rm -rf /var/lib/posta-recovery /etc/posta/recovery \
		/run/posta-recovery-replay-fixture /run/posta-recovery-replay-fixture-backups
	systemctl daemon-reload
}
diagnose() {
	systemctl status --no-pager "$unit" >&2 || true
	journalctl --no-pager -u "$unit" -n 100 >&2 || true
}
list_workspaces() {
	find /var/lib/posta-recovery/workspaces -mindepth 1 -maxdepth 1 -type d -print | sort
}
assert_closed_report() {
	/usr/local/bin/node -e '
const fs=require("fs");
const r=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
if(r.phase!=="COPY_REPLAYED_CLOSED"||r.examined!==1||r.applied!==1||r.alreadyApplied!==0||r.quarantined!==0||r.deferred!==0||r.reconciliationRequired!==true||r.clean!==false||r.authorityCurrent!==false||r.authorityHeadVerified!==false||r.physicalTableBound!==false||r.externalOutcomeConfirmed!==false||r.admission!==false||r.ack!==false||r.deletePermitted!==false||r.send!==false||r.productionReady!==false)process.exit(1);
' "$1/replay-report.json"
}
functional_summary() {
	/usr/local/bin/node -e '
const {DatabaseSync}=require("node:sqlite");
const main=new DatabaseSync(process.argv[1],{readOnly:true});
const spool=new DatabaseSync(process.argv[2],{readOnly:true});
const mode=process.argv[3];
const summary={
  contact:main.prepare("SELECT status FROM contacts WHERE tenant=\x27fixture-tenant\x27 AND id=\x27contact-a\x27").get().status,
  consent:main.prepare("SELECT current FROM intake_subscription_epochs WHERE tenant=\x27fixture-tenant\x27 AND contact=\x27contact-a\x27 AND purpose_id=\x27marketing\x27").get().current,
  job:main.prepare("SELECT status FROM jobs WHERE id=\x27job-a\x27").get().status,
  suppressions:main.prepare("SELECT count(*) AS n FROM suppressions WHERE tenant=\x27fixture-tenant\x27 AND email=\x27person@example.invalid\x27 COLLATE NOCASE").get().n,
  revocations:main.prepare("SELECT count(*) AS n FROM intake_consent_audit WHERE tenant=\x27fixture-tenant\x27 AND contact=\x27contact-a\x27 AND action=\x27revoke\x27").get().n,
  replayMarkers:main.prepare("SELECT count(*) AS n FROM intake_replay_applied WHERE installation=\x27fixture-install\x27").get().n,
  spool:spool.prepare("SELECT state FROM intake_spool_intents").get().state,
};
const expected=mode==="source"
  ? {contact:"subscribed",consent:1,job:"queued",suppressions:0,revocations:0,replayMarkers:0,spool:"pending"}
  : {contact:"unsubscribed",consent:0,job:"suppressed",suppressions:1,revocations:1,replayMarkers:1,spool:"applied"};
if(JSON.stringify(summary)!==JSON.stringify(expected))process.exit(1);
main.close();spool.close();
process.stdout.write(JSON.stringify(summary));
' "$1/main.sqlite" "$1/spool.sqlite" "$2"
}
trap cleanup EXIT INT TERM
trap diagnose ERR

groupadd --system posta-recovery
useradd --system --no-create-home --gid posta-recovery posta-recovery
recovery_gid=$(getent group posta-recovery | cut -d: -f3)
install -d -o root -g posta-recovery -m 0550 /var/lib/posta-recovery/candidate
install -d -o posta-recovery -g posta-recovery -m 0700 /var/lib/posta-recovery/workspaces
install -d -o root -g root -m 0700 /etc/posta/recovery
install -d -o root -g root -m 0700 /run/posta-recovery-replay-fixture
NODE_ENV=test POSTA_TEST_SLICE=1 POSTA_RECOVERY_REPLAY_FIXTURE=1 \
	POSTA_RECOVERY_FIXTURE_GID="$recovery_gid" \
	/usr/local/bin/node /app/tests/helpers/prepare-recovery-replay-systemd-fixture.mjs

systemd-creds setup
systemd-creds encrypt --name=posta-recovery-keyring --with-key=host \
	/run/posta-recovery-replay-fixture/keyring.json \
	/etc/posta/recovery/posta-recovery-keyring.cred
rm -f /run/posta-recovery-replay-fixture/keyring.json
chmod 0400 /etc/posta/recovery/posta-recovery-keyring.cred

before=$(sha256sum /var/lib/posta-recovery/candidate/* | sort)
cp "/app/infra/aws/candidates/paired/$unit" "$runtime/$unit"
mkdir -p "$runtime/$unit.d"
cat > "$runtime/$unit.d/fixture.conf" <<'EOF'
[Service]
ExecStart=
Environment=POSTA_RECOVERY_REPLAY_FIXTURE=1
ExecStart=/bin/sh /app/tests/linux/run-recovery-replay-entrypoint-fixture.sh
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
test "$before" = "$(sha256sum /var/lib/posta-recovery/candidate/* | sort)"
workspace_count=$(find /var/lib/posta-recovery/workspaces -mindepth 1 -maxdepth 1 -type d | wc -l)
test "$workspace_count" -eq 1
workspace=$(find /var/lib/posta-recovery/workspaces -mindepth 1 -maxdepth 1 -type d)
test -s "$workspace/replay-report.json"
assert_closed_report "$workspace"
test -n "$(functional_summary /var/lib/posta-recovery/candidate source)"
first_summary=$(functional_summary "$workspace" copy)
list_workspaces > /run/posta-recovery-replay-fixture/first-workspaces

# A second invocation starts from the same protected source, produces one new
# private copy with the same single functional effect, and never accumulates an
# effect in the operational source.
systemctl start "$unit"
test "$(systemctl show -P Result "$unit")" = success
test "$before" = "$(sha256sum /var/lib/posta-recovery/candidate/* | sort)"
list_workspaces > /run/posta-recovery-replay-fixture/second-workspaces
test "$(wc -l < /run/posta-recovery-replay-fixture/second-workspaces)" -eq 2
second_workspace=$(comm -13 \
	/run/posta-recovery-replay-fixture/first-workspaces \
	/run/posta-recovery-replay-fixture/second-workspaces)
test -n "$second_workspace"
test "$(printf '%s\n' "$second_workspace" | wc -l)" -eq 1
assert_closed_report "$second_workspace"
second_summary=$(functional_summary "$second_workspace" copy)
test "$first_summary" = "$second_summary"
test -n "$(functional_summary /var/lib/posta-recovery/candidate source)"

main_binding=/etc/posta/recovery/posta-recovery-main-closed.json
chmod 0600 "$main_binding"
sed -i 's/"phase":"CLOSED"/"phase":"ACTIVE"/' "$main_binding"
chmod 0400 "$main_binding"
reports_before=$(find /var/lib/posta-recovery/workspaces -name replay-report.json -type f | wc -l)
if systemctl start "$unit"; then
	echo "recovery replay accepted a tampered CLOSED observation" >&2
	exit 1
fi
test "$(systemctl show -P Result "$unit")" = exit-code
test "$before" = "$(sha256sum /var/lib/posta-recovery/candidate/* | sort)"
list_workspaces > /run/posta-recovery-replay-fixture/negative-workspaces
test "$(wc -l < /run/posta-recovery-replay-fixture/negative-workspaces)" -eq 3
negative_workspace=$(comm -13 \
	/run/posta-recovery-replay-fixture/second-workspaces \
	/run/posta-recovery-replay-fixture/negative-workspaces)
test -n "$negative_workspace"
test "$(printf '%s\n' "$negative_workspace" | wc -l)" -eq 1
test ! -e "$negative_workspace/replay.claimed"
test ! -e "$negative_workspace/replay-report.json"
reports_after=$(find /var/lib/posta-recovery/workspaces -name replay-report.json -type f | wc -l)
test "$reports_before" -eq 2
test "$reports_after" -eq "$reports_before"
test -n "$(functional_summary /var/lib/posta-recovery/candidate source)"

echo '{"copyReplayClosed":true,"functionalUnsubscribe":true,"sourcePending":true,"copyApplied":true,"cleanRerun":true,"idempotentFunctionalSummary":true,"tamperedClosedRejected":true,"tamperedReplayReportCreated":false,"network":false,"authorityCurrent":false,"authorityHeadVerified":false,"physicalTableBound":false,"admission":false,"ack":false,"delete":false,"send":false,"productionReady":false}'
