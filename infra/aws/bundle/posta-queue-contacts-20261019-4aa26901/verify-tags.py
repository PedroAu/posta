import json,sqlite3,hashlib,sys
from pathlib import Path
payload=json.loads(Path(sys.argv[1]).read_text());db=sqlite3.connect('file:/opt/posta/data/posta.sqlite?mode=ro',uri=True);db.row_factory=sqlite3.Row
owner=db.execute('SELECT tenant FROM users WHERE email=?',('pedro@rhcursos.com.br',)).fetchone()
assert owner,'Owner workspace missing';tenant=owner['tenant'];assert db.execute('SELECT demo FROM tenants WHERE id=?',(tenant,)).fetchone()['demo']==0
assert db.execute('PRAGMA integrity_check').fetchone()[0]=='ok'
assert len(payload['contacts'])==1683 and len({c['email'] for c in payload['contacts']})==1683
assert sum(c['previousTag']=='Importados' for c in payload['contacts'])==305
pending=0;already=0
for item in payload['contacts']:
 contact=db.execute('SELECT tag FROM contacts WHERE tenant=? AND email=?',(tenant,item['email'])).fetchone()
 assert contact,'Manifest contact missing'
 if contact['tag']==item['tag']:already+=1
 elif item['previousTag']=='Importados' and contact['tag']=='Importados':pending+=1
 else:raise RuntimeError('Tag mismatch; abort without overwriting')
assert pending in (0,305), 'Partial or conflicting pending set'
if sys.argv[2]=='after':assert pending==0 and already==1683
processing=db.execute("SELECT COUNT(*) FROM jobs WHERE status='processing'").fetchone()[0]
assert processing==0,'Active or ambiguous transmission; do not restart blindly'
print(json.dumps({'databaseIntegrity':'ok','contactsTotal':db.execute('SELECT COUNT(*) FROM contacts WHERE tenant=?',(tenant,)).fetchone()[0],'manifestContacts':1683,'pendingTags':pending,'alreadyClassified':already,'processingJobs':processing,'jobsByModeStatus':[dict(r) for r in db.execute('SELECT mode,status,COUNT(*) AS count FROM jobs GROUP BY mode,status')]}))
