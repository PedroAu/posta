#!/bin/bash
set -euo pipefail
umask 077
POSTA_RELEASE=posta-first-campaign-20261021-ccea700c
POSTA_OP=/opt/posta/operations/$POSTA_RELEASE
install -d -m 0700 /opt/posta/operations "$POSTA_OP"
exec 9>/opt/posta/operations/deployment.lock
flock -n 9
cd /opt/posta/app/infra/aws
docker inspect aws-app-1 > "$POSTA_OP/container-preflight.json"
python3 - "$POSTA_OP/container-preflight.json" <<'PY'
import json,sys
x=json.load(open(sys.argv[1]))[0]
e=dict(v.split('=',1) for v in x['Config']['Env'] if '=' in v)
assert x['State']['Health']['Status']=='healthy'
assert e.get('SEND_ENABLED')=='false'
assert e.get('TEST_SEND_ENABLED')=='false'
assert e.get('APP_URL')=='https://posta.rhcursos.com.br'
assert e.get('SES_OWNER_EMAIL')=='pedro@rhcursos.com.br'
assert not any(e.get(k) for k in ('AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','AWS_SESSION_TOKEN'))
print(json.dumps({'healthy':True,'image':x['Image'],'sendEnabled':False,'testSendEnabled':False,'staticCredentialsPresent':False}))
PY
python3 - <<'PY'
import json,sqlite3
db=sqlite3.connect('file:/opt/posta/data/posta.sqlite?mode=ro',uri=True)
assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
tenant=db.execute('SELECT tenant FROM users WHERE email=?',('pedro@rhcursos.com.br',)).fetchone()[0]
result={
 'integrity':'ok',
 'contacts':db.execute('SELECT COUNT(*) FROM contacts WHERE tenant=?',(tenant,)).fetchone()[0],
 'activeJobs':db.execute("SELECT COUNT(*) FROM jobs WHERE tenant=? AND status IN ('queued','processing')",(tenant,)).fetchone()[0],
 'draftExists':bool(db.execute("SELECT 1 FROM entities WHERE tenant=? AND kind='campaigns' AND id=?",(tenant,'rhcursos-esocial-publico-2026-11-ema01-v2')).fetchone()),
}
assert result['activeJobs']==0
print(json.dumps(result))
PY
/usr/local/bin/posta-backup
systemctl is-active posta-backup.timer
docker exec aws-app-1 node scripts/check-ses.mjs > "$POSTA_OP/ses-preflight.json"
chmod 0600 "$POSTA_OP"/*
cat "$POSTA_OP/ses-preflight.json"
