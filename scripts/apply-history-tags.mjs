import { DatabaseSync, backup } from 'node:sqlite';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';

// Administrative, data-only operation. Never starts the Posta worker or sends mail.
const [payloadPath, auditPath] = process.argv.slice(2);
if (!payloadPath || !auditPath || !process.env.DATABASE_PATH)
  throw new Error('Provide payload, private audit path and DATABASE_PATH');
if (process.env.SEND_ENABLED !== 'false') throw new Error('Sending must remain disabled');
const payload = JSON.parse(readFileSync(payloadPath, 'utf8'));
if (payload.operation !== 'rh-history-tags-20261019' || payload.contacts.length !== 1683)
  throw new Error('Unexpected import manifest');
const db = new DatabaseSync(process.env.DATABASE_PATH);
db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=10000;');
const owner = db.prepare('SELECT tenant FROM users WHERE email=?').get('pedro@rhcursos.com.br');
if (!owner || db.prepare('SELECT demo FROM tenants WHERE id=?').get(owner.tenant).demo)
  throw new Error('Owner workspace not found');
const tenant = owner.tenant;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const immutable = () => digest({
  contacts: db.prepare('SELECT id,tenant,email,name,status,consent,source,created FROM contacts ORDER BY id').all(),
  suppressions: db.prepare('SELECT * FROM suppressions ORDER BY tenant,email').all(),
  jobs: db.prepare('SELECT * FROM jobs ORDER BY id').all(),
  entities: db.prepare('SELECT * FROM entities ORDER BY id').all(),
});
mkdirSync(dirname(auditPath), {recursive:true});
await backup(db, auditPath + '.before.sqlite');
const audit = {operation:payload.operation,sourceSHA256:payload.sourceSHA256,tenant,changed:[],alreadyClassified:0};
db.exec('BEGIN IMMEDIATE');
try {
  const before = immutable();
  const select = db.prepare('SELECT id,tag FROM contacts WHERE tenant=? AND email=?');
  const update = db.prepare('UPDATE contacts SET tag=? WHERE tenant=? AND id=? AND tag=?');
  const seen = new Set();
  for (const item of payload.contacts) {
    if (seen.has(item.email) || typeof item.tag !== 'string' || !item.tag.startsWith('Histórico: ') || item.tag.length > 80)
      throw new Error('Invalid classification manifest');
    seen.add(item.email);
    const contact = select.get(tenant,item.email);
    if (!contact) throw new Error('A source contact is missing from the workspace');
    if (contact.tag === item.tag) { audit.alreadyClassified++; continue; }
    if (item.previousTag !== 'Importados' || contact.tag !== item.previousTag)
      throw new Error('Contact tag changed since preparation; do not overwrite');
    const result = update.run(item.tag,tenant,contact.id,item.previousTag);
    if (result.changes !== 1) throw new Error('Concurrent contact change');
    audit.changed.push({id:contact.id,previousTag:contact.tag,tag:item.tag});
  }
  if (immutable() !== before) throw new Error('Unrelated data changed');
  audit.immutableSHA256 = before;
  audit.verified = true;
  audit.completedAt = new Date().toISOString();
  // Record recovery information before committing the mutation.
  writeFileSync(auditPath,JSON.stringify(audit,null,2),{mode:0o600});
  db.exec('COMMIT');
  console.log(JSON.stringify({verified:true,changed:audit.changed.length,alreadyClassified:audit.alreadyClassified,total:payload.contacts.length,sendEnabled:false}));
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
} finally { db.close(); }
