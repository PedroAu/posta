#!/bin/bash
set -euo pipefail

test -f /.dockerenv
test "$(cat /run/posta-recovery-staging-v2-chain-fixture-only)" = \
	disposable-recovery-staging-v2-chain-only
test "$(cat /proc/1/comm)" = systemd
mount --make-shared /run

runtime=/run/systemd/system
materializer=posta-coordinator-recovery-staging-v2-materialize.service
publisher=posta-coordinator-recovery-staging-v2-publish.service
validator=posta-coordinator-recovery-staging-v2-only.service
fixture=/run/posta-recovery-staging-v2-chain-fixture
recovery=/etc/posta/recovery
units=("$materializer" "$publisher" "$validator")

cleanup() {
	for unit in "${units[@]}"; do
		systemctl stop "$unit" >/dev/null 2>&1 || true
		rm -rf "$runtime/$unit" "$runtime/$unit.d"
	done
	rm -rf "$fixture" /var/lib/posta-recovery "$recovery"
	systemctl daemon-reload >/dev/null 2>&1 || true
}
diagnose() {
	for unit in "${units[@]}"; do
		systemctl status --no-pager "$unit" >&2 || true
		journalctl --no-pager -u "$unit" -n 80 >&2 || true
	done
}
trap cleanup EXIT INT TERM
trap diagnose ERR

groupadd --system posta-recovery
useradd --system --no-create-home --gid posta-recovery posta-recovery
install -d -o root -g posta-recovery -m 2770 "$fixture"
install -d -o root -g root -m 0700 "$recovery"
install -d -o posta-recovery -g posta-recovery -m 0700 \
	/var/lib/posta-recovery/archives \
	/var/lib/posta-recovery/workspaces-v2 \
	/var/lib/posta-recovery/staged-v2 \
	/var/lib/posta-recovery/staging-reference-candidate-v2

# LoadCredential still exercises systemd's real credential plumbing. Every
# source is a synthetic marker local to this disposable container.
for name in \
	posta-recovery-archive-handoff-ref \
	posta-recovery-replay-handoff-ref \
	posta-recovery-authority-handover-v2 \
	posta-recovery-journal-manifest-v2 \
	posta-recovery-staging-ref; do
	printf '{"fixture":"%s"}\n' "$name" > "$recovery/$name.json"
	chmod 0400 "$recovery/$name.json"
done
printf '{"fixture":"posta-recovery-journal-keyring-v2"}\n' > "$fixture/keyring.json"
systemd-creds setup
systemd-creds encrypt --name=posta-recovery-journal-keyring-v2 --with-key=host \
	"$fixture/keyring.json" \
	"$recovery/posta-recovery-journal-keyring-v2.cred"
rm -f "$fixture/keyring.json"
chmod 0400 "$recovery/posta-recovery-journal-keyring-v2.cred"

for unit in "${units[@]}"; do
	cp "/app/infra/aws/candidates/paired/$unit" "$runtime/$unit"
	install -d -m 0755 "$runtime/$unit.d"
done
write_dropin() {
	local unit=$1
	local stage=$2
	printf '%s\n' \
		'[Service]' \
		'ExecStart=' \
		'Environment=NODE_ENV=test' \
		'Environment=POSTA_TEST_SLICE=1' \
		'Environment=POSTA_RECOVERY_STAGING_V2_CHAIN_FIXTURE=1' \
		"Environment=POSTA_RECOVERY_STAGING_V2_CHAIN_STAGE=$stage" \
		'ExecStart=/usr/local/bin/node /app/tests/helpers/run-recovery-staging-v2-systemd-chain-fixture.mjs' \
		> "$runtime/$unit.d/fixture.conf"
}
write_dropin "$materializer" materializer
write_dropin "$publisher" publisher
write_dropin "$validator" validator
systemctl daemon-reload
systemd-analyze verify "${units[@]}"

test "$(systemctl show -P User "$materializer")" = posta-recovery
test "$(systemctl show -P User "$publisher")" = root
test "$(systemctl show -P User "$validator")" = posta-recovery
for unit in "${units[@]}"; do
	test "$(systemctl show -P PrivateNetwork "$unit")" = yes
	test "$(systemctl show -P NoNewPrivileges "$unit")" = yes
	test "$(systemctl show -P Restart "$unit")" = no
done
systemctl show -P Requires "$validator" | grep -qw "$publisher"
systemctl show -P After "$validator" | grep -qw "$publisher"

# Starting the validator before materialization must fail in the publisher and
# must not run the validator command.
if systemctl start "$validator"; then
	echo "validator chain accepted a missing materialization" >&2
	exit 1
fi
test "$(systemctl show -P Result "$publisher")" = exit-code
test ! -e "$fixture/publisher.json"
test ! -e "$fixture/validator.json"
systemctl reset-failed "$publisher" "$validator" 2>/dev/null || true

systemctl start "$materializer"
test "$(systemctl show -P Result "$materializer")" = success
systemctl start "$validator"
test "$(systemctl show -P Result "$publisher")" = success
test "$(systemctl show -P Result "$validator")" = success
test "$(systemctl is-active "$publisher")" = active

materializer_started=$(systemctl show -P ExecMainStartTimestampMonotonic "$materializer")
publisher_started=$(systemctl show -P ExecMainStartTimestampMonotonic "$publisher")
validator_started=$(systemctl show -P ExecMainStartTimestampMonotonic "$validator")
test "$materializer_started" -lt "$publisher_started"
test "$publisher_started" -le "$validator_started"

/usr/local/bin/node -e '
const fs=require("fs");
const root=process.argv[1];
const expected=["materializer","publisher","validator"];
for(let i=0;i<expected.length;i+=1){
  const value=JSON.parse(fs.readFileSync(`${root}/${expected[i]}.json`,"utf8"));
  if(value.stage!==expected[i]||value.order!==i+1||value.privateNetwork!==true||value.providerEnvironmentAbsent!==true)process.exit(1);
  for(const gate of Object.values(value.gates))if(gate!==false)process.exit(1);
}
' "$fixture"

cleanup
test ! -e "$fixture"
test ! -e "$recovery"
for unit in "${units[@]}"; do
	test ! -e "$runtime/$unit"
	test ! -e "$runtime/$unit.d"
done
trap - EXIT INT TERM ERR
echo '{"missingMaterializationRejected":true,"materialized":true,"published":true,"validated":true,"ordered":true,"syntheticCredentials":true,"network":false,"authorityCurrent":false,"recoveryValidated":false,"admission":false,"ack":false,"delete":false,"send":false,"productionReady":false,"cleaned":true}'
