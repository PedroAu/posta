#!/bin/sh
set -eu

test "${POSTA_RECOVERY_FIXTURE:-}" = 1
test "$(cat /run/posta-recovery-fixture-only)" = disposable-recovery-only
credential="$CREDENTIALS_DIRECTORY/posta-recovery-manifest"
stat -c '%u %g %a' "$credential" > /run/posta-recovery-fixture-observation/credential.stat
test -r "$credential"
test ! -w "$credential"
exec /usr/local/bin/node /app/scripts/posta-coordinator-recovery-only.mjs
