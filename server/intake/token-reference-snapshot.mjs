import identityMigration from '../migrations/0018-campaign-revision-identity.mjs';
import queueMigration from '../migrations/0017-campaign-queue-controls.mjs';
import runtimeMigration from '../migrations/0016-campaign-runtime-status.mjs';
import authKeyMigration from '../migrations/0015-operational-auth-fingerprint-key.mjs';
import authMigration from '../migrations/0014-operational-auth-sessions.mjs';
import compactMigration from "../migrations/0013-compact-approval-validation.mjs";
import publicationMigration from "../migrations/0012-schedule-authenticated-publication.mjs";
import { publishedJobsSource } from "../published-job-visibility.mjs";
import stagingMigration from "../migrations/0011-schedule-staging.mjs";
// Experimental building block for a future private token index. The caller
// owns the read transaction and must separately establish its cut, fencing,
// key custody, coverage, and freshness. This is not an HTTP handler or ACK.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { types } from 'node:util';
import migration from '../migrations/0008-consent-ledger.mjs';
import currentMigration from '../migrations/0009-suppression-lookup.mjs';
import guardMigration from '../migrations/0010-consent-suppression-guard.mjs';
import { deriveUnsubscribeDeliveryId } from './unsubscribe-delivery-id.mjs';
import { planUnsubscribeScope } from './unsubscribe-scope-plan.mjs';
import { requireSynchronousGuard } from './guard-result.mjs';

// A negative lookup describes only this index. It makes no claim about its freshness.
export class TokenNotInIndex extends Error {
  constructor() { super('token index unavailable'); }
}

const id = value => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
function identifierFrom(type, bytes) {
  if (type !== 'text' || !(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 128 || bytes.includes(0)) throw new Error('token reference unavailable');
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!id(value) || !Buffer.from(value, 'utf8').equals(Buffer.from(bytes))) throw new Error('token reference unavailable');
  return value;
}
function emailFrom(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 1 || bytes.length > 1024 || bytes.includes(0)) throw new Error('token reference unavailable');
  const value = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (!Buffer.from(value, 'utf8').equals(Buffer.from(bytes))) throw new Error('token reference unavailable');
  return value;
}

function fieldsFrom(options, fields) {
  if (!options || typeof options !== 'object' || Array.isArray(options) || types.isProxy(options) || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw new Error('token reference unavailable');
  const descriptors = Object.getOwnPropertyDescriptors(options);
  if (Reflect.ownKeys(descriptors).length !== fields.length || fields.some(name => !descriptors[name] || !('value' in descriptors[name]))) throw new Error('token reference unavailable');
  return Object.fromEntries(fields.map(name => [name, descriptors[name].value]));
}
function checkDatabase(db) {
  if (!db || db.isTransaction !== true || db.prepare('PRAGMA database_list').all().some(row => !['main', 'temp'].includes(row.name)) || db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get()) throw new Error();
  // Recognition of an exact offline catalogue does not authorize migration or admission.
  try { identityMigration.validateSchema(db); return; } catch {}
  try { queueMigration.validateSchema(db); return; } catch {}
  try { runtimeMigration.validateSchema(db); return; } catch {}
  try { authKeyMigration.validateSchema(db); return; } catch {}
  try { authMigration.validateSchema(db); return; } catch {}
  try { compactMigration.validateSchema(db); return; } catch {}
  try { publicationMigration.validateSchema(db); return; } catch {}
  try { stagingMigration.validateSchema(db); }
  catch { try { guardMigration.validateSchema(db); } catch { try { currentMigration.validateSchema(db); } catch { migration.validateSchema(db); } } }
}
function captureValidated({ db, installationId, tenantId, token, deliveryKey, ambiguousOwners }) {
  if (!db || db.isTransaction !== true || !id(installationId) || !id(tenantId) || typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token) || !Buffer.isBuffer(deliveryKey) || deliveryKey.length !== 32) throw new Error('token reference unavailable');
    const jobs = db.prepare(`SELECT typeof(j.id) AS id_type,CAST(j.id AS BLOB) AS id_bytes,typeof(j.tenant) AS tenant_type,CAST(j.tenant AS BLOB) AS tenant_bytes,typeof(j.contact) AS contact_type,CAST(j.contact AS BLOB) AS contact_bytes,CAST(j.email AS BLOB) AS email_bytes,
        typeof(b.tenant) AS binding_tenant_type,CAST(b.tenant AS BLOB) AS binding_tenant_bytes,typeof(b.contact) AS binding_contact_type,CAST(b.contact AS BLOB) AS binding_contact_bytes,typeof(b.epoch_id) AS epoch_type,CAST(b.epoch_id AS BLOB) AS epoch_bytes,typeof(b.purpose_id) AS purpose_type,CAST(b.purpose_id AS BLOB) AS purpose_bytes,
        CAST(c.email AS BLOB) AS current_email
      FROM main.${publishedJobsSource(db)} j LEFT JOIN main.intake_job_consent b ON b.job=j.id
      LEFT JOIN main.contacts c ON c.tenant=j.tenant AND c.id=j.contact
      WHERE j.tenant=? AND j.token=? AND j.mode IN ('ses','smtp','ses-test') LIMIT 2`).all(tenantId, token);
    if (jobs.length !== 1) throw new Error();
    const row = jobs[0];
    const job = { id: identifierFrom(row.id_type, row.id_bytes), tenant: identifierFrom(row.tenant_type, row.tenant_bytes), contact: identifierFrom(row.contact_type, row.contact_bytes), epoch_id: identifierFrom(row.epoch_type, row.epoch_bytes), purpose_id: identifierFrom(row.purpose_type, row.purpose_bytes) };
    if (identifierFrom(row.binding_tenant_type, row.binding_tenant_bytes) !== job.tenant || identifierFrom(row.binding_contact_type, row.binding_contact_bytes) !== job.contact || !(row.current_email instanceof Uint8Array) || !Buffer.from(row.current_email).equals(Buffer.from(row.email_bytes))) throw new Error();
    const email = emailFrom(row.email_bytes);
    if (ambiguousOwners) {
      if (ambiguousOwners.has(job.contact)) throw new Error();
    } else {
      const owners = db.prepare('SELECT typeof(id) AS id_type,CAST(id AS BLOB) AS id_bytes FROM main.contacts WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2').all(tenantId, email);
      if (owners.length !== 1 || identifierFrom(owners[0].id_type, owners[0].id_bytes) !== job.contact) throw new Error();
    }
    const history = db.prepare('SELECT typeof(epoch_id) AS epoch_type,CAST(epoch_id AS BLOB) AS epoch_bytes,typeof(purpose_id) AS purpose_type,CAST(purpose_id AS BLOB) AS purpose_bytes,current FROM main.intake_subscription_epochs WHERE tenant=? AND contact=? ORDER BY epoch_id,purpose_id LIMIT 129').all(tenantId, job.contact);
    if (history.length > 128 || history.some(item => ![0, 1].includes(item.current))) throw new Error();
    const consentSnapshot = history.map(item => ({ epochId: identifierFrom(item.epoch_type, item.epoch_bytes), purposeId: identifierFrom(item.purpose_type, item.purpose_bytes), active: item.current === 1 }));
    planUnsubscribeScope(consentSnapshot, consentSnapshot);
    if (!consentSnapshot.some(row => row.epochId === job.epoch_id && row.purposeId === job.purpose_id)) throw new Error();
    const deliveryId = deriveUnsubscribeDeliveryId({ key: deliveryKey, installationId, tenantId, token, consentEpochs: consentSnapshot });
    const reference = Buffer.from(JSON.stringify({ version: 2, installationId, tenantId, jobId: job.id, contactId: job.contact, email, subscriptionEpochId: job.epoch_id, purposeId: job.purpose_id, consentSnapshot }));
    if (reference.length > 16384) { reference.fill(0); throw new Error(); }
    return Object.freeze({ deliveryId, reference });
}

export function captureTokenReference(options) {
  if (process.env.NODE_ENV === 'production') throw new Error('token reference unavailable');
  const input = fieldsFrom(options, ['db', 'installationId', 'tenantId', 'token', 'deliveryKey']);
  try { checkDatabase(input.db); return captureValidated(input); }
  catch { throw new Error('token reference unavailable'); }
}

// In-memory rehearsal of a frozen tenant index. The reference buffers contain
// personal data; no encryption, durable publication or freshness authority is
// supplied here. A fake fence or a locked JS object is not proof of isolation.
export function buildMemoryTokenIndex(options) {
  if (process.env.NODE_ENV === 'production') throw new Error('token index unavailable');
  const input = fieldsFrom(options, ['db', 'installationId', 'tenantId', 'deliveryKey', 'lookupKey', 'maxRecords', 'assertFence']);
  const { db, installationId, tenantId, maxRecords, assertFence } = input;
  if (!id(installationId) || !id(tenantId) || !Buffer.isBuffer(input.deliveryKey) || input.deliveryKey.length !== 32 || !Buffer.isBuffer(input.lookupKey) || input.lookupKey.length !== 32 || timingSafeEqual(input.deliveryKey, input.lookupKey) || !Number.isSafeInteger(maxRecords) || maxRecords < 1 || maxRecords > 100000 || typeof assertFence !== 'function' || types.isProxy(assertFence)) throw new Error('token index unavailable');
  const deliveryKey = Buffer.from(input.deliveryKey), lookupKey = Buffer.from(input.lookupKey), entries = new Map();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const item of entries.values()) item.reference.fill(0);
    entries.clear(); deliveryKey.fill(0); lookupKey.fill(0);
  };
  const guard = () => {
    if (closed) throw new Error('token index unavailable');
    try { requireSynchronousGuard(assertFence(), 'token index unavailable'); }
    catch { close(); throw new Error('token index unavailable'); }
  };
  const lookup = token => createHmac('sha256', lookupKey).update(JSON.stringify(['posta/token-index-memory/v1', installationId, tenantId, token])).digest('hex');
  try {
    guard(); checkDatabase(db); guard();
    // Determine collisions once inside the same read transaction. A separate
    // per-job NOCASE scan is quadratic on legacy schemas without that index.
    const ambiguousOwners = new Set();
    const collisions = db.prepare('SELECT typeof(id) AS id_type,CAST(id AS BLOB) AS id_bytes FROM (SELECT id,COUNT(*) OVER (PARTITION BY email COLLATE NOCASE) AS n FROM main.contacts WHERE tenant=?) WHERE n>1 LIMIT 100001').iterate(tenantId);
    for (const row of collisions) {
      guard();
      if (db.isTransaction !== true || ambiguousOwners.size >= 100000) throw new Error();
      ambiguousOwners.add(identifierFrom(row.id_type, row.id_bytes));
    }
    guard();
    const records = db.prepare(`SELECT typeof(token) AS token_type,CAST(token AS BLOB) AS token_bytes FROM main.${publishedJobsSource(db)} WHERE tenant=? AND mode IN ('ses','smtp','ses-test') ORDER BY id LIMIT ?`).iterate(tenantId, maxRecords + 1);
    let count = 0;
    for (const row of records) {
      guard();
      if (db.isTransaction !== true || ++count > maxRecords || row.token_type !== 'text' || !(row.token_bytes instanceof Uint8Array) || row.token_bytes.length !== 64) throw new Error();
      const token = Buffer.from(row.token_bytes).toString('ascii');
      if (!/^[0-9a-f]{64}$/.test(token) || !Buffer.from(token, 'ascii').equals(Buffer.from(row.token_bytes))) throw new Error();
      const entry = captureValidated({ db, installationId, tenantId, token, deliveryKey, ambiguousOwners });
      const indexKey = lookup(token);
      if (entries.has(indexKey)) { entry.reference.fill(0); throw new Error(); }
      entries.set(indexKey, entry);
    }
    guard();
    if (db.isTransaction !== true) throw new Error();
    const mac = createHmac('sha256', lookupKey);
    const frame = value => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
      const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length);
      mac.update(size); mac.update(bytes);
    };
    for (const value of ['posta/token-index-commitment/v1', installationId, tenantId, String(entries.size)]) frame(value);
    for (const [key, item] of [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      guard(); frame(key); frame(item.deliveryId); frame(item.reference);
    }
    guard();
    if (db.isTransaction !== true) throw new Error();
    const digest = mac.digest('hex');
    return Object.freeze({
      resolve(token) {
        guard();
        if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) throw new TokenNotInIndex();
        const entry = entries.get(lookup(token));
        guard();
        if (!entry) throw new TokenNotInIndex();
        return Object.freeze({ deliveryId: entry.deliveryId, reference: Buffer.from(entry.reference) });
      },
      status() { return Object.freeze({ count: entries.size, closed, durable: false, authenticated: false, httpAcknowledgementPermitted: false }); },
      commitment() {
        guard();
        return Object.freeze({ digest, count: entries.size, authenticated: false, fresh: false, httpAcknowledgementPermitted: false });
      },
      close,
    });
  } catch { close(); throw new Error('token index unavailable'); }
}
