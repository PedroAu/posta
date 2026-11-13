#!/bin/bash
set -euo pipefail
umask 077
POSTA_OP=/opt/posta/operations/posta-queue-contacts-20261019-4aa26901
exec 9>/opt/posta/operations/deployment.lock
flock -n 9
cd /opt/posta/app/infra/aws
POSTA_NEW_IMAGE=$(cat "$POSTA_OP/image-after.txt")
POSTA_DATA_UID=$(stat -c %u /opt/posta/data/posta.sqlite)
POSTA_DATA_GID=$(stat -c %g /opt/posta/data/posta.sqlite)
install -d -m 0700 -o "$POSTA_DATA_UID" -g "$POSTA_DATA_GID" "$POSTA_OP/transaction"
cp "$POSTA_OP/tags.json" "$POSTA_OP/transaction/tags.json"
chown "$POSTA_DATA_UID:$POSTA_DATA_GID" "$POSTA_OP/transaction/tags.json"
chmod 0600 "$POSTA_OP/transaction/tags.json"
docker exec aws-app-1 node --input-type=module -e "if(process.env.SEND_ENABLED!=='false'||process.env.TEST_SEND_ENABLED!=='false')process.exit(1);console.log(JSON.stringify({bothSendGatesDisabled:true}));"
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user "$POSTA_DATA_UID:$POSTA_DATA_GID" --tmpfs /tmp -v /opt/posta/data:/app/data -v "$POSTA_OP/transaction:/operation" --entrypoint node "$POSTA_NEW_IMAGE" --input-type=module -e "import fs from 'node:fs';fs.accessSync('/app/data/posta.sqlite',fs.constants.R_OK|fs.constants.W_OK);fs.accessSync('/operation',fs.constants.W_OK);fs.accessSync('/operation/tags.json',fs.constants.R_OK);console.log(JSON.stringify({dataOwnerAccessVerified:true,user:process.getuid()}));"
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" before
/usr/local/bin/posta-backup
trap 'docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app' EXIT
docker compose stop --timeout 40 app
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" before
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user "$POSTA_DATA_UID:$POSTA_DATA_GID" --tmpfs /tmp -e DATABASE_PATH=/app/data/posta.sqlite -e SEND_ENABLED=false -e TEST_SEND_ENABLED=false -v /opt/posta/data:/app/data -v "$POSTA_OP/transaction:/operation" -v /opt/posta/app/scripts/apply-history-tags.mjs:/apply-history-tags.mjs:ro --entrypoint node "$POSTA_NEW_IMAGE" /apply-history-tags.mjs /operation/tags.json /operation/tag-audit.json > "$POSTA_OP/tag-update-result.json"
cat "$POSTA_OP/tag-update-result.json"
cp -p "$POSTA_OP/transaction/tag-audit.json" "$POSTA_OP/tag-audit.json"
cp -p "$POSTA_OP/transaction/tag-audit.json.before.sqlite" "$POSTA_OP/tag-audit.json.before.sqlite"
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" after > "$POSTA_OP/tags-after.json"
cat "$POSTA_OP/tags-after.json"
docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app
trap - EXIT
docker exec aws-app-1 node --input-type=module -e "const r=await fetch('http://127.0.0.1:4311/api/health');if(!r.ok||process.env.SEND_ENABLED!=='false'||process.env.TEST_SEND_ENABLED!=='false')process.exit(1);console.log(JSON.stringify({health:r.status,sendEnabled:false,testSendEnabled:false}));"
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" after > "$POSTA_OP/final-data-check.json"
/usr/local/bin/posta-backup
chmod 0600 "$POSTA_OP/tag-audit.json" "$POSTA_OP/tag-audit.json.before.sqlite" "$POSTA_OP/tag-update-result.json" "$POSTA_OP/tags-after.json" "$POSTA_OP/final-data-check.json"
cat "$POSTA_OP/final-data-check.json"
printf '%s\n' 'Tag transaction and deployment complete'
