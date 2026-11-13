#!/bin/bash
set -euo pipefail
umask 077
POSTA_RELEASE=posta-first-campaign-20261021-ccea700c
POSTA_OP=/opt/posta/operations/$POSTA_RELEASE
POSTA_BUCKET=posta-host-storagebucket-utonebke37ib
POSTA_PREFIX=releases/$POSTA_RELEASE
install -d -m 0700 /opt/posta/operations "$POSTA_OP"
exec 9>/opt/posta/operations/deployment.lock
flock -n 9
cd /opt/posta/app/infra/aws

for POSTA_FILE in source.tgz campaign.json apply-first-campaign.mjs verify-cleanup.mjs smoke.mjs; do
  aws s3 cp "s3://$POSTA_BUCKET/$POSTA_PREFIX/$POSTA_FILE" "$POSTA_OP/$POSTA_FILE" --region us-east-2 --only-show-errors
done
printf '%s  %s\n' 01a8bdf7de52941ef4ece46a8516846aee206d5767fc4c0d24bed62098b43409 "$POSTA_OP/source.tgz" | sha256sum -c -
printf '%s  %s\n' ccea700c8e2686d00a2692230fef1e4e662ea042ccd1702d435c0d6083a65bf1 "$POSTA_OP/campaign.json" | sha256sum -c -
printf '%s  %s\n' f83389bee13553978e883bf1684d8c7fe635c2d921767a7352959136323e0753 "$POSTA_OP/apply-first-campaign.mjs" | sha256sum -c -
printf '%s  %s\n' 310e9b4ad3d7095141d8312d7b84729adabc7537a1a411efe491342bf6fa1621 "$POSTA_OP/verify-cleanup.mjs" | sha256sum -c -
printf '%s  %s\n' 1208c421d348cde855f5a1729736c762e12d75470b96d519bc5b33d3f26dcf19 "$POSTA_OP/smoke.mjs" | sha256sum -c -
chmod 0444 "$POSTA_OP/campaign.json" "$POSTA_OP/apply-first-campaign.mjs" "$POSTA_OP/verify-cleanup.mjs" "$POSTA_OP/smoke.mjs"

docker inspect aws-app-1 > "$POSTA_OP/container-before.json"
python3 - "$POSTA_OP/container-before.json" <<'PY'
import json,sys
x=json.load(open(sys.argv[1]))[0]
e=dict(v.split('=',1) for v in x['Config']['Env'] if '=' in v)
assert x['State']['Health']['Status']=='healthy'
assert e.get('SEND_ENABLED')=='false' and e.get('TEST_SEND_ENABLED')=='false'
assert e.get('APP_URL')=='https://posta.rhcursos.com.br'
assert e.get('SES_OWNER_EMAIL')=='pedro@rhcursos.com.br'
assert not any(e.get(k) for k in ('AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'))
PY
python3 - <<'PY'
from pathlib import Path
p=Path('production.env')
lines=[line for line in p.read_text().splitlines() if not line.startswith(('SEND_ENABLED=','TEST_SEND_ENABLED='))]
p.write_text('\n'.join(lines+['SEND_ENABLED=false','TEST_SEND_ENABLED=false'])+'\n')
p.chmod(0o600)
PY
/usr/local/bin/posta-backup
cp -p production.env "$POSTA_OP/production.env.before"
tar --exclude='infra/aws/production.env' --exclude='node_modules' --exclude='dist' --exclude='data' --exclude='docs/evidence' -czf "$POSTA_OP/source-before.tgz" -C /opt/posta/app Dockerfile package.json package-lock.json index.html tsconfig.json vite.config.ts src server scripts
POSTA_OLD_IMAGE=$(docker inspect --format '{{.Image}}' aws-app-1)
docker tag "$POSTA_OLD_IMAGE" "$POSTA_RELEASE-before"
tar -xzf "$POSTA_OP/source.tgz" -C /opt/posta/app
docker compose build app
POSTA_NEW_IMAGE=$(docker image inspect aws-app --format '{{.Id}}')
printf '%s\n' "$POSTA_NEW_IMAGE" > "$POSTA_OP/image-after.txt"
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 0 --tmpfs /tmp -v "$POSTA_OP/smoke.mjs:/smoke.mjs:ro" --entrypoint node "$POSTA_NEW_IMAGE" /smoke.mjs > "$POSTA_OP/smoke-result.json"

rollback_image() {
  docker tag "$POSTA_RELEASE-before" aws-app
  docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app
}
trap rollback_image ERR
docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app
docker exec aws-app-1 node --input-type=module -e "const r=await fetch('http://127.0.0.1:4311/api/health');if(!r.ok||process.env.SEND_ENABLED!=='false'||process.env.TEST_SEND_ENABLED!=='false')process.exit(1)"
trap - ERR

POSTA_DATA_UID=$(stat -c %u /opt/posta/data/posta.sqlite)
POSTA_DATA_GID=$(stat -c %g /opt/posta/data/posta.sqlite)
install -o "$POSTA_DATA_UID" -g "$POSTA_DATA_GID" -m 0600 /dev/null "$POSTA_OP/unsubscribe-token.txt"
install -o "$POSTA_DATA_UID" -g "$POSTA_DATA_GID" -m 0600 /dev/null "$POSTA_OP/validation-result.json"
restart_app() {
  docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app
}
trap restart_app EXIT
docker compose stop --timeout 40 app
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user "$POSTA_DATA_UID:$POSTA_DATA_GID" --tmpfs /tmp -e DATABASE_PATH=/app/data/posta.sqlite -e CAMPAIGN_PATH=/campaign.json -e TOKEN_PATH=/unsubscribe-token.txt -e SEND_ENABLED=false -e TEST_SEND_ENABLED=false -v /opt/posta/data:/app/data -v "$POSTA_OP/apply-first-campaign.mjs:/apply-first-campaign.mjs:ro" -v "$POSTA_OP/campaign.json:/campaign.json:ro" -v "$POSTA_OP/unsubscribe-token.txt:/unsubscribe-token.txt" --entrypoint node "$POSTA_NEW_IMAGE" /apply-first-campaign.mjs > "$POSTA_OP/apply-result.json"
restart_app
POSTA_TOKEN=$(tr -d '\n' < "$POSTA_OP/unsubscribe-token.txt")
curl --fail --silent --show-error "https://posta.rhcursos.com.br/u/$POSTA_TOKEN" > "$POSTA_OP/unsubscribe-get.html"
grep -q 'Confirmar cancelamento de inscrição' "$POSTA_OP/unsubscribe-get.html"
curl --fail --silent --show-error --request POST "https://posta.rhcursos.com.br/u/$POSTA_TOKEN" > "$POSTA_OP/unsubscribe-post.html"
grep -q 'Sua inscrição foi cancelada' "$POSTA_OP/unsubscribe-post.html"
docker compose stop --timeout 40 app
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user "$POSTA_DATA_UID:$POSTA_DATA_GID" --tmpfs /tmp -e DATABASE_PATH=/app/data/posta.sqlite -e CAMPAIGN_PATH=/campaign.json -e EVIDENCE_PATH=/validation-result.json -v /opt/posta/data:/app/data -v "$POSTA_OP/verify-cleanup.mjs:/verify-cleanup.mjs:ro" -v "$POSTA_OP/campaign.json:/campaign.json:ro" -v "$POSTA_OP/validation-result.json:/validation-result.json" --entrypoint node "$POSTA_NEW_IMAGE" /verify-cleanup.mjs
rm -f "$POSTA_OP/unsubscribe-token.txt" "$POSTA_OP/unsubscribe-get.html" "$POSTA_OP/unsubscribe-post.html"
restart_app
trap - EXIT
docker exec aws-app-1 node --input-type=module -e "const r=await fetch('http://127.0.0.1:4311/api/health');if(!r.ok||process.env.SEND_ENABLED!=='false'||process.env.TEST_SEND_ENABLED!=='false')process.exit(1);console.log(JSON.stringify({health:r.status,sendEnabled:false,testSendEnabled:false}))"
/usr/local/bin/posta-backup
chmod 0600 "$POSTA_OP"/*
cat "$POSTA_OP/apply-result.json"
cat "$POSTA_OP/validation-result.json"
