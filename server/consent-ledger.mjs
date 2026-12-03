import { publishedJobsSource } from "./published-job-visibility.mjs";
// Candidate consent ledger for future jobs. Not wired to HTTP, scheduling or
// production until the migration, token index and authority are integrated.
import { randomUUID } from "node:crypto";

export const CONSENT_LEDGER_SCHEMA_SQL = `
CREATE TABLE intake_subscription_epochs(tenant TEXT NOT NULL,contact TEXT NOT NULL,epoch_id TEXT NOT NULL,purpose_id TEXT NOT NULL,current INTEGER NOT NULL CHECK(current IN (0,1)),PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
CREATE UNIQUE INDEX intake_one_current_epoch ON intake_subscription_epochs(tenant,contact,purpose_id) WHERE current=1;
CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,contact TEXT NOT NULL,epoch_id TEXT NOT NULL,purpose_id TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL CHECK(action IN ('grant','revoke')),evidence TEXT NOT NULL,created TEXT NOT NULL);
CREATE TABLE intake_consent_operations(operation_id TEXT PRIMARY KEY NOT NULL,tenant TEXT NOT NULL,contact TEXT NOT NULL,actor TEXT NOT NULL,payload_hash TEXT,state TEXT NOT NULL CHECK(state IN ('request','completed','rejected','closed')),epoch_id TEXT,created_at TEXT NOT NULL);
CREATE TRIGGER intake_consent_operation_no_replace BEFORE INSERT ON intake_consent_operations WHEN EXISTS(SELECT 1 FROM intake_consent_operations WHERE operation_id=NEW.operation_id) BEGIN SELECT RAISE(ABORT,'Operação imutável'); END;
CREATE TRIGGER intake_consent_operation_no_delete BEFORE DELETE ON intake_consent_operations BEGIN SELECT RAISE(ABORT,'Operação imutável'); END;
CREATE TRIGGER intake_consent_operation_update_guard BEFORE UPDATE ON intake_consent_operations WHEN OLD.state!='request' OR NEW.state NOT IN ('completed','rejected') OR OLD.operation_id IS NOT NEW.operation_id OR OLD.tenant IS NOT NEW.tenant OR OLD.contact IS NOT NEW.contact OR OLD.actor IS NOT NEW.actor OR OLD.payload_hash IS NOT NEW.payload_hash OR OLD.created_at IS NOT NEW.created_at BEGIN SELECT RAISE(ABORT,'Operação imutável'); END;
CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT NOT NULL,contact TEXT NOT NULL,epoch_id TEXT NOT NULL,purpose_id TEXT NOT NULL,created TEXT NOT NULL,FOREIGN KEY(tenant,contact,epoch_id,purpose_id) REFERENCES intake_subscription_epochs(tenant,contact,epoch_id,purpose_id));
CREATE TABLE intake_revision_purpose(revision TEXT PRIMARY KEY,tenant TEXT NOT NULL,campaign TEXT NOT NULL,purpose_id TEXT NOT NULL);
CREATE TABLE campaign_schedule_materializations(intent_id TEXT PRIMARY KEY NOT NULL,tenant TEXT NOT NULL,campaign TEXT NOT NULL,revision TEXT NOT NULL,mode TEXT NOT NULL,job_count INTEGER NOT NULL CHECK(job_count>0),created_at TEXT NOT NULL,FOREIGN KEY(intent_id) REFERENCES campaign_schedule_intents(id));
CREATE TABLE campaign_schedule_auto_attempts(intent_id TEXT PRIMARY KEY NOT NULL,tenant TEXT NOT NULL,campaign TEXT NOT NULL,created_at TEXT NOT NULL,FOREIGN KEY(intent_id) REFERENCES campaign_schedule_intents(id));
CREATE TRIGGER campaign_schedule_auto_attempt_guard BEFORE INSERT ON campaign_schedule_auto_attempts WHEN EXISTS(SELECT 1 FROM campaign_schedule_auto_attempts WHERE intent_id=NEW.intent_id) OR NOT EXISTS(SELECT 1 FROM campaign_schedule_intents i WHERE i.id=NEW.intent_id AND i.tenant=NEW.tenant AND i.campaign=NEW.campaign AND NOT EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=i.id) AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='cancel')) BEGIN SELECT RAISE(ABORT,'Tentativa indisponível'); END;
CREATE TRIGGER campaign_schedule_auto_attempt_no_update BEFORE UPDATE ON campaign_schedule_auto_attempts BEGIN SELECT RAISE(ABORT,'Tentativa imutável'); END;
CREATE TRIGGER campaign_schedule_auto_attempt_no_delete BEFORE DELETE ON campaign_schedule_auto_attempts BEGIN SELECT RAISE(ABORT,'Tentativa imutável'); END;
CREATE TRIGGER campaign_schedule_materialization_scope BEFORE INSERT ON campaign_schedule_materializations WHEN EXISTS(SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=NEW.intent_id) OR NOT EXISTS(SELECT 1 FROM campaign_schedule_intents i JOIN entities e ON e.id=i.campaign AND e.tenant=i.tenant AND e.kind='campaigns' WHERE i.id=NEW.intent_id AND i.tenant=NEW.tenant AND i.campaign=NEW.campaign AND i.revision=NEW.revision AND i.mode=NEW.mode AND json_extract(e.data,'$.status')='queued' AND json_extract(e.data,'$.approvalRevision')=i.revision AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='cancel')) OR NEW.job_count!=(SELECT count(*) FROM jobs j JOIN campaign_job_approvals a ON a.job=j.id AND a.tenant=j.tenant AND a.campaign=j.campaign AND a.revision=NEW.revision JOIN intake_job_consent b ON b.job=j.id AND b.tenant=j.tenant AND b.contact=j.contact WHERE j.tenant=NEW.tenant AND j.campaign=NEW.campaign AND j.mode=NEW.mode) OR NEW.job_count!=(SELECT count(*) FROM jobs j WHERE j.tenant=NEW.tenant AND j.campaign=NEW.campaign AND j.mode=NEW.mode) BEGIN SELECT RAISE(ABORT,'Materialização inválida'); END;
CREATE TRIGGER campaign_schedule_materialization_no_update BEFORE UPDATE ON campaign_schedule_materializations BEGIN SELECT RAISE(ABORT,'Materialização imutável'); END;
CREATE TRIGGER campaign_schedule_materialization_no_delete BEFORE DELETE ON campaign_schedule_materializations BEGIN SELECT RAISE(ABORT,'Materialização imutável'); END;
CREATE TABLE intake_replay_effects(installation TEXT NOT NULL,tenant TEXT NOT NULL,epoch_id TEXT NOT NULL,purpose_id TEXT NOT NULL,PRIMARY KEY(installation,tenant,epoch_id,purpose_id));
CREATE TABLE intake_replay_applied(installation TEXT NOT NULL,intent_id TEXT NOT NULL,payload_digest BLOB NOT NULL,applied_at TEXT NOT NULL,PRIMARY KEY(installation,intent_id));
CREATE TRIGGER intake_consent_audit_no_replace BEFORE INSERT ON intake_consent_audit WHEN EXISTS(SELECT 1 FROM intake_consent_audit WHERE id=NEW.id) BEGIN SELECT RAISE(ABORT,'Auditoria imutável'); END;
CREATE TRIGGER intake_job_consent_no_replace BEFORE INSERT ON intake_job_consent WHEN EXISTS(SELECT 1 FROM intake_job_consent WHERE job=NEW.job) BEGIN SELECT RAISE(ABORT,'Vínculo imutável'); END;
CREATE TRIGGER intake_revision_purpose_insert_guard BEFORE INSERT ON intake_revision_purpose WHEN EXISTS(SELECT 1 FROM intake_revision_purpose WHERE revision=NEW.revision) OR NOT EXISTS(SELECT 1 FROM campaign_revisions r WHERE r.id=NEW.revision AND r.tenant=NEW.tenant AND r.campaign=NEW.campaign AND json_type(r.payload,'$.window.purpose')='text' AND json_extract(r.payload,'$.window.purpose')=NEW.purpose_id) BEGIN SELECT RAISE(ABORT,'Finalidade de revisão inválida'); END;
CREATE TRIGGER intake_revision_purpose_no_update BEFORE UPDATE ON intake_revision_purpose BEGIN SELECT RAISE(ABORT,'Finalidade imutável'); END;
CREATE TRIGGER intake_revision_purpose_no_delete BEFORE DELETE ON intake_revision_purpose BEGIN SELECT RAISE(ABORT,'Finalidade imutável'); END;
CREATE TRIGGER intake_job_consent_insert_guard BEFORE INSERT ON intake_job_consent WHEN NOT EXISTS(SELECT 1 FROM jobs j JOIN contacts c ON c.tenant=j.tenant AND c.id=j.contact AND c.email=j.email JOIN intake_subscription_epochs e ON e.tenant=j.tenant AND e.contact=j.contact AND e.epoch_id=NEW.epoch_id AND e.purpose_id=NEW.purpose_id AND e.current=1 WHERE j.id=NEW.job AND j.tenant=NEW.tenant AND j.contact=NEW.contact AND j.status='queued' AND j.mode IN ('smtp','ses') AND c.status='subscribed' AND c.consent=1 AND NOT EXISTS(SELECT 1 FROM suppressions s WHERE s.tenant=j.tenant AND s.email=j.email)) BEGIN SELECT RAISE(ABORT,'Vínculo indisponível'); END;
CREATE TRIGGER intake_epoch_no_replace BEFORE INSERT ON intake_subscription_epochs WHEN EXISTS(SELECT 1 FROM intake_subscription_epochs WHERE tenant=NEW.tenant AND contact=NEW.contact AND epoch_id=NEW.epoch_id AND purpose_id=NEW.purpose_id) OR EXISTS(SELECT 1 FROM intake_subscription_epochs WHERE tenant=NEW.tenant AND contact=NEW.contact AND purpose_id=NEW.purpose_id AND current=1 AND NEW.current=1) BEGIN SELECT RAISE(ABORT,'Época imutável'); END;
CREATE TRIGGER intake_consent_audit_no_update BEFORE UPDATE ON intake_consent_audit BEGIN SELECT RAISE(ABORT,'Auditoria imutável'); END;
CREATE TRIGGER intake_consent_audit_no_delete BEFORE DELETE ON intake_consent_audit BEGIN SELECT RAISE(ABORT,'Auditoria imutável'); END;
CREATE TRIGGER intake_job_consent_no_update BEFORE UPDATE ON intake_job_consent BEGIN SELECT RAISE(ABORT,'Vínculo imutável'); END;
CREATE TRIGGER intake_job_consent_no_delete BEFORE DELETE ON intake_job_consent BEGIN SELECT RAISE(ABORT,'Vínculo imutável'); END;
CREATE TRIGGER intake_bound_job_no_replace BEFORE INSERT ON jobs WHEN EXISTS(SELECT 1 FROM jobs j JOIN intake_job_consent b ON b.job=j.id WHERE j.id=NEW.id OR j.token=NEW.token OR (j.campaign=NEW.campaign AND j.contact=NEW.contact AND j.mode=NEW.mode)) BEGIN SELECT RAISE(ABORT,'Job vinculado imutável'); END;
CREATE TRIGGER intake_bound_job_no_replace_on_update BEFORE UPDATE ON jobs WHEN EXISTS(SELECT 1 FROM jobs j JOIN intake_job_consent b ON b.job=j.id WHERE j.id!=OLD.id AND (j.id=NEW.id OR j.token=NEW.token OR (j.campaign=NEW.campaign AND j.contact=NEW.contact AND j.mode=NEW.mode))) BEGIN SELECT RAISE(ABORT,'Job vinculado imutável'); END;
CREATE TRIGGER intake_bound_job_no_delete BEFORE DELETE ON jobs WHEN EXISTS(SELECT 1 FROM intake_job_consent WHERE job=OLD.id) BEGIN SELECT RAISE(ABORT,'Job vinculado imutável'); END;
CREATE TRIGGER intake_bound_job_identity_no_update BEFORE UPDATE ON jobs WHEN EXISTS(SELECT 1 FROM intake_job_consent WHERE job=OLD.id) AND (OLD.id IS NOT NEW.id OR OLD.tenant IS NOT NEW.tenant OR OLD.campaign IS NOT NEW.campaign OR OLD.contact IS NOT NEW.contact OR OLD.email IS NOT NEW.email OR OLD.token IS NOT NEW.token OR OLD.mode IS NOT NEW.mode OR OLD.html IS NOT NEW.html OR OLD.subject IS NOT NEW.subject OR OLD.sender IS NOT NEW.sender OR OLD.reply_to IS NOT NEW.reply_to OR OLD.created IS NOT NEW.created) BEGIN SELECT RAISE(ABORT,'Job vinculado imutável'); END;
CREATE TRIGGER intake_epoch_contact_no_replace BEFORE INSERT ON contacts WHEN EXISTS(SELECT 1 FROM contacts c JOIN intake_subscription_epochs e ON e.tenant=c.tenant AND e.contact=c.id WHERE c.id=NEW.id OR (c.tenant=NEW.tenant AND c.email=NEW.email)) BEGIN SELECT RAISE(ABORT,'Identidade de contato protegida'); END;
CREATE TRIGGER intake_epoch_contact_no_replace_update BEFORE UPDATE ON contacts WHEN EXISTS(SELECT 1 FROM contacts c JOIN intake_subscription_epochs e ON e.tenant=c.tenant AND e.contact=c.id WHERE c.id!=OLD.id AND (c.id=NEW.id OR (c.tenant=NEW.tenant AND c.email=NEW.email))) BEGIN SELECT RAISE(ABORT,'Identidade de contato protegida'); END;
CREATE TRIGGER intake_epoch_contact_no_delete BEFORE DELETE ON contacts WHEN EXISTS(SELECT 1 FROM intake_subscription_epochs WHERE tenant=OLD.tenant AND contact=OLD.id) BEGIN SELECT RAISE(ABORT,'Identidade de contato protegida'); END;
CREATE TRIGGER intake_epoch_contact_identity_no_update BEFORE UPDATE ON contacts WHEN EXISTS(SELECT 1 FROM intake_subscription_epochs WHERE tenant=OLD.tenant AND contact=OLD.id) AND (OLD.id IS NOT NEW.id OR OLD.tenant IS NOT NEW.tenant) BEGIN SELECT RAISE(ABORT,'Identidade de contato protegida'); END;
CREATE TRIGGER intake_epoch_no_delete BEFORE DELETE ON intake_subscription_epochs BEGIN SELECT RAISE(ABORT,'Época imutável'); END;
CREATE TRIGGER intake_epoch_transition BEFORE UPDATE ON intake_subscription_epochs WHEN OLD.tenant IS NOT NEW.tenant OR OLD.contact IS NOT NEW.contact OR OLD.epoch_id IS NOT NEW.epoch_id OR OLD.purpose_id IS NOT NEW.purpose_id OR OLD.current!=1 OR NEW.current!=0 BEGIN SELECT RAISE(ABORT,'Transição inválida'); END;
`;
const identifier = /^[A-Za-z0-9._:-]{1,128}$/;
const id = x => typeof x === "string" && identifier.test(x);
function exactStoredText(type, bytes) {
  if (type !== 'text' || !(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > 1024 || bytes.includes(0)) throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 });
  let value;
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 }); }
  if (!Buffer.from(value, 'utf8').equals(Buffer.from(bytes))) throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 });
  return value;
}
function activeConsentEpochs(db, tenant, contact) {
  return db.prepare("SELECT typeof(epoch_id) AS epoch_type,CAST(epoch_id AS BLOB) AS epoch_bytes,typeof(purpose_id) AS purpose_type,CAST(purpose_id AS BLOB) AS purpose_bytes FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND current=1").all(tenant, contact)
    .map(row => ({ epoch_id: exactStoredText(row.epoch_type, row.epoch_bytes), purpose_id: exactStoredText(row.purpose_type, row.purpose_bytes) }));
}
function inputs({ tenant, contact, purpose, actor, evidence, now }) {
  if (![tenant, contact, purpose, actor].every(id) || typeof evidence !== "string" || !evidence.trim() || Buffer.byteLength(evidence) > 2048 || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Consentimento inválido");
  return now.toISOString();
}
function transaction(db, work) {
  if (db.isTransaction !== false) throw new Error("Transação indisponível");
  db.exec("BEGIN IMMEDIATE");
  try { const result = work(); db.exec("COMMIT"); return result; } catch (error) { db.exec("ROLLBACK"); throw error; }
}
function actorExists(db, tenant, actor) {
  if (!db.prepare("SELECT 1 FROM users WHERE id=? AND tenant=?").get(actor, tenant)) throw new Error("Responsável indisponível");
}
// Keep historical rows intact while avoiding new case-variant duplicates.
// All callers already hold an IMMEDIATE transaction.
function ensureSuppressed(db, tenant, email, created) {
  if (db.isTransaction !== true) throw new Error('Transação indisponível');
  db.prepare('INSERT OR IGNORE INTO suppressions(tenant,email,created) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE)').run(tenant, email, created, tenant, email);
}
export function grantExplicitConsent(db, args) {
  return transaction(db, () => grantExplicitConsentInTransaction(db, args));
}
export function grantExplicitConsentInTransaction(db, args) {
  if (db.isTransaction !== true) throw new Error("Transação indisponível");
  const created = inputs(args);
    actorExists(db, args.tenant, args.actor);
    const person = db.prepare("SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes,status,consent FROM contacts WHERE tenant=? AND id=?").get(args.tenant, args.contact);
    if (!person || person.status !== "subscribed" || person.consent !== 1) throw new Error("Inscrição indisponível");
    const email = exactStoredText(person.email_type, person.email_bytes);
    if (db.prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE").get(args.tenant, email)) throw new Error("Inscrição indisponível");
    const epoch = randomUUID();
    db.prepare("INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,1)").run(args.tenant, args.contact, epoch, args.purpose);
    db.prepare("INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)").run(randomUUID(), args.tenant, args.contact, epoch, args.purpose, args.actor, "grant", args.evidence, created);
    return epoch;
}
export function revokeConsent(db, args) {
  const created = inputs(args);
  return transaction(db, () => {
    actorExists(db, args.tenant, args.actor);
    const person = db.prepare("SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM contacts WHERE tenant=? AND id=?").get(args.tenant, args.contact);
    const epochs = activeConsentEpochs(db, args.tenant, args.contact);
    const epoch = epochs.find(item => item.purpose_id === args.purpose);
    if (!person || !epoch) throw new Error("Inscrição indisponível");
    const email = exactStoredText(person.email_type, person.email_bytes);
    db.prepare("UPDATE intake_subscription_epochs SET current=0 WHERE tenant=? AND contact=? AND current=1").run(args.tenant, args.contact);
    ensureSuppressed(db, args.tenant, email, created);
    db.prepare("UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND id=?").run(args.tenant, args.contact);
    db.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND (email=? COLLATE NOCASE OR contact=?) AND status IN ('queued','staged')").run(args.tenant, email, args.contact);
    const audit = db.prepare("INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)");
    for (const item of epochs) audit.run(randomUUID(), args.tenant, args.contact, item.epoch_id, item.purpose_id, args.actor, "revoke", args.evidence, created);
    return epoch.epoch_id;
  });
}
// Manual cancellation is global. Each active grant is revoked and audited in
// the same transaction as suppression and pending-job updates.
export function suppressContactManually(db, { tenant, contact, actor, now }) {
  if (![tenant, contact, actor].every(id) || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Cancelamento indisponível');
  const created = now.toISOString();
  return transaction(db, () => {
    actorExists(db, tenant, actor);
    const person = db.prepare('SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM contacts WHERE tenant=? AND id=?').get(tenant, contact);
    if (!person) throw new Error('Contato indisponível');
    const email = exactStoredText(person.email_type, person.email_bytes);
    const present = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('intake_subscription_epochs','intake_consent_audit')").get().n;
    if (present !== 0 && present !== 2) throw Object.assign(new Error('Registro de consentimento indisponível.'), { status: 503 });
    if (present === 2) {
      const epochs = activeConsentEpochs(db, tenant, contact);
      const updated = db.prepare('UPDATE intake_subscription_epochs SET current=0 WHERE tenant=? AND contact=? AND current=1').run(tenant, contact);
      if (updated.changes !== epochs.length) throw new Error('Registro de consentimento indisponível');
      const audit = db.prepare('INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)');
      for (const epoch of epochs) audit.run(randomUUID(), tenant, contact, epoch.epoch_id, epoch.purpose_id, actor, 'revoke', 'manual_unsubscribe', created);
    }
    ensureSuppressed(db, tenant, email, created);
    db.prepare("UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND id=?").run(tenant, contact);
    db.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND (email=? COLLATE NOCASE OR contact=?) AND status IN ('queued','staged')").run(tenant, email, contact);
  });
}

// Local legacy HTTP path only; the production bootstrap remains closed until
// durable intake and fencing are proven. Never infer a missing historical
// binding when there is an active consent ledger for this contact.
export function suppressFromDirectLink(db, { token, now }) {
  if (typeof token !== 'string' || !token || Buffer.byteLength(token) > 1024 || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error('Descadastro indisponível');
  const created = now.toISOString();
  return transaction(db, () => {
    const row = db.prepare(`SELECT typeof(id) AS id_type,CAST(id AS BLOB) AS id_bytes,typeof(tenant) AS tenant_type,CAST(tenant AS BLOB) AS tenant_bytes,typeof(contact) AS contact_type,CAST(contact AS BLOB) AS contact_bytes,typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM ${publishedJobsSource(db)} WHERE token=? AND mode IN ('smtp','ses','ses-test')`).get(token);
    if (!row) return false;
    const job = Object.fromEntries(['id', 'tenant', 'contact', 'email'].map(field => [field, exactStoredText(row[`${field}_type`], row[`${field}_bytes`])]));
    // A legacy job can outlive its contact. An address later assigned to a
    // different contact is not proof that the new contact requested this.
    const addressOwners = db.prepare('SELECT typeof(id) AS id_type,CAST(id AS BLOB) AS id_bytes FROM contacts WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2').all(job.tenant,job.email);
    if (addressOwners.length > 1 || (addressOwners.length === 1 && exactStoredText(addressOwners[0].id_type, addressOwners[0].id_bytes) !== job.contact)) throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 });
    let verifiedContact = false;
    const present = db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table' AND name IN ('intake_subscription_epochs','intake_consent_audit','intake_job_consent')").get().n;
    if (present !== 0 && present !== 3) throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 });
    if (present === 3) {
      const rawBinding = db.prepare('SELECT typeof(tenant) AS tenant_type,CAST(tenant AS BLOB) AS tenant_bytes,typeof(contact) AS contact_type,CAST(contact AS BLOB) AS contact_bytes,typeof(epoch_id) AS epoch_id_type,CAST(epoch_id AS BLOB) AS epoch_id_bytes,typeof(purpose_id) AS purpose_id_type,CAST(purpose_id AS BLOB) AS purpose_id_bytes FROM intake_job_consent WHERE job=?').get(job.id);
      const binding = rawBinding && Object.fromEntries(['tenant', 'contact', 'epoch_id', 'purpose_id'].map(field => [field, exactStoredText(rawBinding[`${field}_type`], rawBinding[`${field}_bytes`])]));
      const active = activeConsentEpochs(db,job.tenant,job.contact);
      if (binding) {
        const history = db.prepare('SELECT 1 FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND epoch_id=? AND purpose_id=?').get(binding.tenant,binding.contact,binding.epoch_id,binding.purpose_id);
        const person = db.prepare('SELECT typeof(email) AS email_type,CAST(email AS BLOB) AS email_bytes FROM contacts WHERE tenant=? AND id=?').get(job.tenant,job.contact);
        if (!history || binding.tenant !== job.tenant || binding.contact !== job.contact || !person || exactStoredText(person.email_type, person.email_bytes) !== job.email) throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 });
        verifiedContact = true;
        const changed = db.prepare('UPDATE intake_subscription_epochs SET current=0 WHERE tenant=? AND contact=? AND current=1').run(job.tenant,job.contact);
        if (changed.changes !== active.length) throw new Error('Descadastro indisponível');
        const audit = db.prepare('INSERT INTO intake_consent_audit VALUES(?,?,?,?,?,?,?,?,?)');
        for (const epoch of active) audit.run(randomUUID(),job.tenant,job.contact,epoch.epoch_id,epoch.purpose_id,'system.unsubscribe','revoke',`unsubscribe_job:${job.id}`,created);
      } else if (active.length || db.prepare('SELECT 1 FROM contacts c JOIN intake_subscription_epochs e ON e.tenant=c.tenant AND e.contact=c.id AND e.current=1 WHERE c.tenant=? AND c.email=? COLLATE NOCASE LIMIT 1').get(job.tenant,job.email)) {
        throw Object.assign(new Error('Descadastro temporariamente indisponível.'), { status: 503 });
      }
    }
    ensureSuppressed(db, job.tenant, job.email, created);
    db.prepare("UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND email=? COLLATE NOCASE").run(job.tenant,job.email);
    if (verifiedContact) db.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND (email=? COLLATE NOCASE OR contact=?) AND status IN ('queued','staged')").run(job.tenant,job.email,job.contact);
    else db.prepare("UPDATE jobs SET status='suppressed' WHERE tenant=? AND email=? COLLATE NOCASE AND status IN ('queued','staged')").run(job.tenant,job.email);
    return true;
  });
}

// Call in the same transaction as a new job insert; it never reconstructs a
// binding for pre-existing jobs. Only the trusted future executor may call it.
function bindNewJobConsent(db, { tenant, contact, job, purpose, now }) {
  if (db.isTransaction !== true || ![tenant, contact, job, purpose].every(id) || !(now instanceof Date) || !Number.isFinite(now.getTime())) throw new Error("Vínculo indisponível");
  const row = db.prepare(`SELECT j.email,c.status,c.consent,e.epoch_id FROM ${publishedJobsSource(db)} j JOIN contacts c ON c.tenant=j.tenant AND c.id=j.contact AND c.email=j.email JOIN intake_subscription_epochs e ON e.tenant=c.tenant AND e.contact=c.id AND e.purpose_id=? AND e.current=1 WHERE j.id=? AND j.tenant=? AND j.contact=? AND j.status='queued' AND j.mode IN ('smtp','ses') AND NOT EXISTS (SELECT 1 FROM suppressions s WHERE s.tenant=j.tenant AND s.email=j.email COLLATE NOCASE)`).get(purpose, job, tenant, contact);
  if (!row || row.status !== "subscribed" || row.consent !== 1) throw new Error("Vínculo indisponível");
  db.prepare("INSERT INTO intake_job_consent VALUES(?,?,?,?,?,?)").run(job, tenant, contact, row.epoch_id, purpose, now.toISOString());
  return row.epoch_id;
}

// A new row and its immutable consent binding succeed or fail together. The
// caller owns the enclosing transaction and must not use this for old jobs.
export function insertBoundCampaignJob(db, { job, purpose, now }) {
  if (db.isTransaction !== true || !job || typeof job !== "object" || ![job.id,job.tenant,job.contact,purpose].every(id)) throw new Error("Vínculo indisponível");
  const fields = ["id","tenant","campaign","contact","email","status","mode","html","subject","sender","reply_to","token","created"];
  if (job.status !== "queued" || !["smtp","ses"].includes(job.mode) || fields.some(field => typeof job[field] !== "string")) throw new Error("Vínculo indisponível");
  db.exec("SAVEPOINT posta_bound_job");
  try {
    db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(...fields.map(field => job[field]));
    const epoch = bindNewJobConsent(db, { tenant: job.tenant, contact: job.contact, job: job.id, purpose, now });
    db.exec("RELEASE posta_bound_job");
    return epoch;
  } catch (error) { db.exec("ROLLBACK TO posta_bound_job; RELEASE posta_bound_job"); throw error; }
}
