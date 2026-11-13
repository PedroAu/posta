#!/bin/bash
# Requires the isolated VM layout in docs/qa/intake-peer-linux.md.
set -euo pipefail
state=/var/lib/posta-coordinator
origin=http://127.0.0.1:18431
unit=posta-coordinator.service
# Never stop a real Posta deployment. Check the actual loaded program and test
# entry point before any state change. This script expects a fresh fixture.
test "$(id -u)" = 0
systemctl show --value -p ExecStart "$unit" | grep -Fq '/opt/posta/current/tests/helpers/intake-peer-service.mjs'
systemctl show --value -p Environment "$unit" | grep -Fq 'NODE_ENV=test'
test ! -e "$state/arm"
test ! -e "$state/after-commit"
test ! -e "$state/recovered"

post() {
  curl --noproxy '*' -sS --max-time 12 -o /dev/null -w '%{http_code}' \
    -H 'Content-Type: application/x-www-form-urlencoded' --data 'List-Unsubscribe=One-Click' "$origin/u/$1/one-click"
}
await_file() {
  for _ in $(seq 1 150); do test ! -e "$1" || return 0; sleep 0.05; done
  echo "fixture deadline" >&2; return 1
}
assert_state() {
  python3 - "$state" "$1" "$2" <<'PY'
from pathlib import Path
import sqlite3, json, sys
d=Path(json.loads((Path(sys.argv[1])/'fixture.json').read_text())['dir'])
with sqlite3.connect((d/'spool.sqlite').as_uri()+'?mode=ro', uri=True) as db:
    assert db.execute('select kind,state,count(*) from intake_spool_intents group by kind,state order by kind').fetchall()==[('sns','pending',1),('unsubscribe','pending',int(sys.argv[2]))]
    assert db.execute('select count(*) from intake_candidate_receipt_order').fetchone()==(int(sys.argv[2])+1,)
with sqlite3.connect((d/'authority.sqlite').as_uri()+'?mode=ro', uri=True) as db:
    assert db.execute('select state from state').fetchone()==(sys.argv[3],)
PY
}

await_file "$state/fixture.json"
for role in posta-coordinator posta-receiver; do
  pid=$(systemctl show -P MainPID "$role.service")
  test "$(stat -c %U "/proc/$pid")" = "$role"
  test "$(cat "/proc/$pid/comm")" = node
done
if runuser -u posta-receiver -g posta-channel -- test -r "$state/fixture.json"; then exit 1; fi
test ! -e /run/posta-intake-channel/coordinator.sock
event=$(/opt/posta/current/bin/node /opt/posta/current/tests/linux/sign-peer-event.mjs /root/posta-linux-test/sns.key)
event_post() {
  curl --noproxy '*' -sS --max-time 12 -o /dev/null -w '%{http_code}' -H 'Content-Type: text/plain' --data-binary "$1" "$origin/webhooks/ses"
}
test "$(event_post "$event")" = 503
test "$(event_post "$event")" = 503
changed=$(python3 -c 'import json,sys; v=json.load(sys.stdin); v["Message"]="different"; print(json.dumps(v))' <<<"$event")
test "$(event_post "$changed")" = 403
test "$(post fixture-first)" = 503
test "$(post fixture-first)" = 503
assert_state 1 CONFIRMED
echo 'separate service UIDs, single pending intent after retry'
touch "$state/arm"
result=$(mktemp)
trap 'rm -f -- "$result"' EXIT
post fixture-interrupted > "$result" & client=$!
await_file "$state/after-commit"
assert_state 2 PREPARED
systemctl kill --signal=SIGKILL --kill-who=main "$unit"
wait "$client" || true
case "$(cat "$result")" in 000|503) ;; *) echo 'unexpected crash reply' >&2; exit 1;; esac
assert_state 2 PREPARED
rm -- "$state/arm"
systemctl stop posta-receiver.socket posta-receiver.service "$unit"
systemctl reset-failed "$unit"
systemctl start "$unit"
await_file /run/posta-intake-channel/coordinator.sock
# Same Unix account as the receiver, but not the systemd unit's MainPID.
runuser -u posta-receiver -g posta-channel -- python3 -c \
 'import socket; s=socket.socket(socket.AF_UNIX); s.settimeout(3); s.connect("/run/posta-intake-channel/coordinator.sock"); assert s.recv(1)==b""'
systemctl start posta-receiver.service
await_file "$state/recovered"
test "$(post fixture-interrupted)" = 503
assert_state 2 CONFIRMED
echo 'interrupted commit reconciled, retry deduplicated, send veto active'
systemctl stop posta-receiver.service posta-receiver.socket
await_file "$state/peer-lost"
echo 'unrelated process refused, receiver loss closed admission'
