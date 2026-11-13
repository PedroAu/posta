#!/bin/sh
# Local-only, synthetic DynamoDB service. No published ports, real credentials,
# persistent volume or connection to AWS. Requires both images cached locally.
set -eu
ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
DB_IMAGE='amazon/dynamodb-local@sha256:6ada631ec7aa5fc83446855eb17233e3dad184fec47477e8140c6c569cfe0c86'
NODE_IMAGE='node:22-bookworm-slim@sha256:c3de60bf2f9dd0ac6370e6117950ff62d6e339527e7472301c9c78a017978392'
if [ "${POSTA_FIXTURE_REAL_FLOCK:-0}" = 1 ]; then
  # This pinned local image includes Python, required by the flock helper.
  NODE_IMAGE='sha256:14078204b6bb268c107ceff6d3c43f45a888105e5c2b18b14c32b3409d93a1b0'
fi
docker image inspect "$DB_IMAGE" >/dev/null
docker image inspect "$NODE_IMAGE" >/dev/null
SUFFIX=$(node -e "process.stdout.write(require('node:crypto').randomBytes(8).toString('hex'))")
NETWORK="posta-dynamo-fixture-$SUFFIX"
CONTAINER="posta-dynamo-fixture-$SUFFIX"
network_created=false
container_started=false
cleanup() {
  if [ "$container_started" = true ]; then docker stop --time 1 "$CONTAINER" >/dev/null 2>&1 || true; fi
  if [ "$network_created" = true ]; then docker network rm "$NETWORK" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT HUP INT TERM
docker network create --internal "$NETWORK" >/dev/null
network_created=true
docker run --detach --rm --pull never --name "$CONTAINER" --network "$NETWORK" --network-alias dynamo \
  --read-only --tmpfs /tmp:rw,exec,nosuid,nodev,size=128m --cap-drop ALL --security-opt no-new-privileges \
  "$DB_IMAGE" -jar DynamoDBLocal.jar -inMemory -sharedDb >/dev/null
container_started=true
ready=false
for _ in $(seq 1 30); do
  if docker logs "$CONTAINER" 2>&1 | grep -q 'Initializing DynamoDB Local'; then ready=true; break; fi
  sleep 0.5
done
if [ "$ready" != true ]; then echo 'fixture service unavailable' >&2; exit 1; fi
if ! docker run --rm --pull never --network "$NETWORK" --read-only \
  -e "POSTA_FIXTURE_REAL_FLOCK=${POSTA_FIXTURE_REAL_FLOCK:-0}" \
  --tmpfs /tmp:rw,nosuid,nodev,size=32m,mode=1777 --cap-drop ALL --security-opt no-new-privileges \
  --mount "type=bind,source=$ROOT,target=/workspace,readonly" --workdir /workspace --user node \
  "$NODE_IMAGE" node scripts/verify-dynamo-local.mjs; then
  docker logs "$CONTAINER" >&2 || true
  exit 1
fi
