#!/bin/bash
set -euo pipefail
umask 077
POSTA_RELEASE=posta-queue-contacts-20261019-4aa26901
POSTA_OP=/opt/posta/operations/$POSTA_RELEASE
install -d -m 0700 /opt/posta/operations "$POSTA_OP"
exec 9>/opt/posta/operations/deployment.lock
flock -n 9
cd /opt/posta/app/infra/aws
test -f production.env
docker inspect aws-app-1 > "$POSTA_OP/container-before.json"
python3 - "$POSTA_OP/container-before.json" <<'CHECK'
import json,sys
x=json.load(open(sys.argv[1]))[0];e=dict(s.split('=',1) for s in x['Config']['Env'] if '=' in s)
assert e.get('APP_URL')=='https://posta.rhcursos.com.br'
assert e.get('SES_OWNER_EMAIL')=='pedro@rhcursos.com.br'
assert e.get('SEND_ENABLED')=='false','Unexpected enabled campaign sends: stop and inspect'
assert not any(e.get(k) for k in ('AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'))
print(json.dumps({'runtimeBefore':{'sendEnabled':e.get('SEND_ENABLED'),'testSendEnabled':e.get('TEST_SEND_ENABLED')},'imageBefore':x['Image']}))
CHECK
df -Pm /opt/posta | awk 'NR==2 && $4 < 2048 { exit 1 }'
aws s3 cp s3://posta-host-storagebucket-utonebke37ib/releases/posta-queue-contacts-20261019-4aa26901/source.tgz "$POSTA_OP/source.tgz" --region us-east-2 --only-show-errors
aws s3 cp s3://posta-host-storagebucket-utonebke37ib/backups/posta-queue-contacts-20261019-4aa26901/tags.json "$POSTA_OP/tags.json" --region us-east-2 --only-show-errors
aws s3 cp s3://posta-host-storagebucket-utonebke37ib/releases/posta-queue-contacts-20261019-4aa26901/helpers.tgz "$POSTA_OP/helpers.tgz" --region us-east-2 --only-show-errors
printf '%s  %s\n' 7c8d40f006b8d1ae1248e1d86dfa487adc700b4fc6b2b78ac3634695ff292fcd "$POSTA_OP/source.tgz" | sha256sum -c -
printf '%s  %s\n' caa64f261b94f99da8e1d99e7b5d1a87b819a37c2d4f757533e8ac0db437ec5b "$POSTA_OP/tags.json" | sha256sum -c -
printf '%s  %s\n' 8be9e6edf1543b9278d0807a8a2cb9b071143e82e1a2aa8fa6e605933b3756d3 "$POSTA_OP/helpers.tgz" | sha256sum -c -
tar -xzf "$POSTA_OP/helpers.tgz" -C "$POSTA_OP"
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" before > "$POSTA_OP/tags-before.json"
cat "$POSTA_OP/tags-before.json"
/usr/local/bin/posta-backup
cp -p production.env "$POSTA_OP/production.env.before"
python3 - <<'DISABLE'
from pathlib import Path
p=Path('production.env');lines=[l for l in p.read_text().splitlines() if not l.strip().startswith(('SEND_ENABLED=','TEST_SEND_ENABLED='))]
p.write_text('\n'.join(lines+['SEND_ENABLED=false','TEST_SEND_ENABLED=false'])+'\n');p.chmod(0o600)
DISABLE
docker tag "$(docker inspect --format '{{.Image}}' aws-app-1)" "$POSTA_RELEASE-before"
docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app
docker exec aws-app-1 node --input-type=module -e "if(process.env.SEND_ENABLED!=='false'||process.env.TEST_SEND_ENABLED!=='false')process.exit(1);console.log(JSON.stringify({bothSendGatesDisabledBeforeBuild:true}));"
tar --exclude='infra/aws/production.env' --exclude='node_modules' --exclude='dist' --exclude='data' --exclude='docs/evidence' -czf "$POSTA_OP/source-before.tgz" -C /opt/posta/app Dockerfile package.json package-lock.json index.html tsconfig.json vite.config.ts src server scripts
# No production environment, database, Caddy or Compose configuration is in this source package.
tar -xzf "$POSTA_OP/source.tgz" -C /opt/posta/app
docker compose build app
POSTA_NEW_IMAGE=$(docker image inspect aws-app --format '{{.Id}}')
printf '%s\n' "$POSTA_NEW_IMAGE" > "$POSTA_OP/image-after.txt"
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 0 --tmpfs /tmp -v "$POSTA_OP/smoke.mjs:/smoke.mjs:ro" --entrypoint node "$POSTA_NEW_IMAGE" /smoke.mjs > "$POSTA_OP/smoke-result.json"
cat "$POSTA_OP/smoke-result.json"
docker compose stop --timeout 40 app
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" before > "$POSTA_OP/tags-before-transaction.json"
/usr/local/bin/posta-backup
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --user 0 --tmpfs /tmp -e DATABASE_PATH=/app/data/posta.sqlite -e SEND_ENABLED=false -e TEST_SEND_ENABLED=false -v /opt/posta/data:/app/data -v "$POSTA_OP:/operation" -v /opt/posta/app/scripts/apply-history-tags.mjs:/apply-history-tags.mjs:ro --entrypoint node "$POSTA_NEW_IMAGE" /apply-history-tags.mjs /operation/tags.json /operation/tag-audit.json > "$POSTA_OP/tag-update-result.json"
cat "$POSTA_OP/tag-update-result.json"
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" after > "$POSTA_OP/tags-after.json"
cat "$POSTA_OP/tags-after.json"
docker compose up -d --no-build --force-recreate --wait --wait-timeout 120 app
docker exec aws-app-1 node --input-type=module -e "const r=await fetch('http://127.0.0.1:4311/api/health');if(!r.ok||process.env.SEND_ENABLED!=='false'||process.env.TEST_SEND_ENABLED!=='false')process.exit(1);console.log(JSON.stringify({health:r.status,sendEnabled:false,testSendEnabled:false,provider:process.env.EMAIL_PROVIDER,owner:process.env.SES_OWNER_EMAIL}));"
python3 "$POSTA_OP/verify-tags.py" "$POSTA_OP/tags.json" after > "$POSTA_OP/final-data-check.json"
/usr/local/bin/posta-backup
chmod 0600 "$POSTA_OP"/*
cat "$POSTA_OP/final-data-check.json"
printf '%s\n' "Deployment complete: $POSTA_RELEASE"
