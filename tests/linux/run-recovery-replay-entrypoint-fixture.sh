#!/bin/sh
set -eu

test "${POSTA_RECOVERY_REPLAY_FIXTURE:-}" = 1
test "$(cat /run/posta-recovery-replay-fixture-only)" = disposable-recovery-replay-only
for name in posta-recovery-manifest posta-recovery-replay-manifest \
	posta-recovery-keyring posta-recovery-sns-trust \
	posta-recovery-main-closed posta-recovery-dlq-closed; do
	credential="$CREDENTIALS_DIRECTORY/$name"
	test -r "$credential"
	test ! -w "$credential"
done
exec /usr/local/bin/node /app/scripts/posta-coordinator-recovery-replay-only.mjs
