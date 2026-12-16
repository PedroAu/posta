// V5 only. The caller authenticates the snapshot, verifies an empty session
// genesis and compares each replayed Merkle root to its journal entry.
import {DatabaseSync} from 'node:sqlite';
import {campaignRevisionOperationIdValid} from '../campaign-revision-write-contract.mjs';
import {operationalAuthAuthorityId} from './operational-auth-domain.mjs';
import {ownerSessionContext, ownerSessionFingerprint, ownerSessionMarker} from './owner-session-profile.mjs';

const fail = () => { throw new Error('Histórico de sessão indisponível.'); };
const digest = /^[0-9a-f]{64}$/;
// Match the V5 writer's issue window, including the maximum JS Date.
const lifetime = 7 * 86400000;

// The table and column names are constants below. Check TEXT bytes directly:
// SQLite-to-JS conversion can hide a NUL suffix or replace invalid UTF-8.
function* rows(db, table, fields) {
  const bytes = fields.map(field => `CAST(${field} AS BLOB) AS ${field}_bytes`);
  const statement = db.prepare(`SELECT *, ${bytes.join(',')} FROM main.${table} NOT INDEXED`);
  statement.setReadBigInts(true);
  for (const row of statement.iterate()) {
    for (const field of fields) {
      const value = row[field];
      if (field === 'session_token' && value === null) continue;
      if (typeof value !== 'string' || !Buffer.from(value).equals(row[field+'_bytes'])) fail();
    }
    if (Object.hasOwn(row,'expires')) {
      if (typeof row.expires !== 'bigint' || !Number.isSafeInteger(Number(row.expires))) fail();
      row.expires = Number(row.expires);
    }
    yield row;
  }
}

function indexEvents(profile, active, anchor, archive) {
  const events = new Map(), uuids = new Set();
  const sessions = new Map(), keys = new Set(), revoked = new Map();
  const receiptFields = ['operation_id','tenant','user_id','request_fingerprint','created'];
  function register(operation, row) {
    const uuid = row.operation_id;
    const created = Date.parse(row.created);
    if (!campaignRevisionOperationIdValid(uuid) || uuids.has(uuid) ||
        row.tenant !== archive.tenantId || row.user_id !== archive.actor ||
        !digest.test(row.request_fingerprint) || !Number.isSafeInteger(created) || created < 0 ||
        created + lifetime > 8640000000000000 ||
        new Date(created).toISOString() !== row.created) fail();
    const id = operationalAuthAuthorityId(anchor,{operation,operationId:uuid});
    if (events.has(id) || events.size >= anchor.maxJournalEntries) fail();
    const event = {operation, uuid, created, fingerprint:row.request_fingerprint};
    events.set(id,event);
    uuids.add(uuid);
    return event;
  }

  for (const row of rows(active,'sessions',['token','user'])) {
    if (row.user !== archive.actor || sessions.has(row.token) || sessions.size >= anchor.maxJournalEntries) fail();
    sessions.set(row.token,row.expires);
  }
  for (const key of rows(active,'logout_operation_keys',['operation_id','key_id','state'])) {
    if (key.key_id !== anchor.lookupKeyId || key.state !== 'confirmed' ||
        keys.has(key.operation_id) || keys.size >= anchor.maxJournalEntries) fail();
    keys.add(key.operation_id);
  }
  for (const row of rows(active,'logout_operations',receiptFields)) {
    const logout = register('auth.logout',row);
    if (!keys.delete(logout.uuid)) fail();
    // Logout retained R. Only its scoped fingerprint F can recover the
    // erased login marker. Neither the cookie nor a password is needed.
    const fingerprint = ownerSessionFingerprint(profile,logout.fingerprint);
    if (revoked.has(fingerprint)) fail();
    revoked.set(fingerprint,logout);
  }
  if (keys.size) fail();

  const fingerprints = new Set();
  const fields = [...receiptFields,'session_token','state'];
  for (const row of rows(active,'login_operations',fields)) {
    const login = register('auth.login',row);
    login.expires = row.expires;
    if (login.expires !== login.created + lifetime || fingerprints.has(login.fingerprint)) fail();
    fingerprints.add(login.fingerprint);
    const logout = revoked.get(login.fingerprint);
    if (row.state === 'active') {
      if (logout || !row.session_token || sessions.get(row.session_token) !== row.expires) fail();
      const reference = row.session_token.slice(-64);
      if (!digest.test(reference) || ownerSessionMarker(reference) !== row.session_token ||
          ownerSessionFingerprint(profile,reference) !== login.fingerprint) fail();
      login.marker = row.session_token;
      sessions.delete(login.marker);
    } else if (row.state === 'revoked') {
      if (!logout || row.session_token !== null || logout.created < login.created ||
          logout.created >= login.expires) fail();
      login.marker = ownerSessionMarker(logout.fingerprint);
      logout.login = login;
      revoked.delete(login.fingerprint);
    } else fail();
  }
  if (sessions.size || revoked.size) fail();
  return events;
}

function insertLogin(db, login, archive) {
  const {marker,uuid,fingerprint,expires,created} = login;
  const {actor,tenantId} = archive;
  if (db.prepare('INSERT INTO main.sessions VALUES(?,?,?)').run(marker,actor,expires).changes !== 1 ||
      db.prepare("INSERT INTO main.login_operations VALUES(?,?,?,?,?,'active',?,?)")
        .run(uuid,tenantId,actor,fingerprint,marker,expires,new Date(created).toISOString()).changes !== 1) fail();
}

function revokeLogin(db, logout, archive, keyId) {
  const {login,uuid,fingerprint,created} = logout;
  const {actor,tenantId} = archive;
  if (db.prepare('DELETE FROM main.sessions WHERE token=? AND user=? AND expires=?')
    .run(login.marker,actor,login.expires).changes !== 1) fail();
  // Revocation must be the effect of the catalogued trigger.
  if (!db.prepare(`SELECT 1 FROM main.login_operations WHERE operation_id=? AND user_id=? AND tenant=?
      AND request_fingerprint=? AND state='revoked' AND session_token IS NULL`)
    .get(login.uuid,actor,tenantId,login.fingerprint)) fail();
  if (db.prepare('INSERT INTO main.logout_operations VALUES(?,?,?,?,?)')
    .run(uuid,fingerprint,tenantId,actor,new Date(created).toISOString()).changes !== 1 ||
      db.prepare("INSERT INTO main.logout_operation_keys VALUES(?,?,'confirmed')").run(uuid,keyId).changes !== 1) fail();
}

export function createOwnerSessionReplay(profile, active) {
  const {anchor,selection:{archive}} = ownerSessionContext(profile);
  if (!(active instanceof DatabaseSync)) fail();
  const events = indexEvents(profile,active,anchor,archive);
  const live = new Map();
  let target, closed = false;
  function check() {
    if (closed || ownerSessionContext(profile).anchor !== anchor) fail();
  }
  return Object.freeze({
    apply(db,id) {
      check();
      // A failed or partial transition cannot be resumed on another copy.
      closed = true;
      if (!(db instanceof DatabaseSync) || !db.isTransaction || db === active || (target && db !== target)) fail();
      target = db;
      const event = events.get(id);
      if (!event) fail();
      if (event.operation === 'auth.login') {
        if (live.has(event.marker)) fail();
        insertLogin(db,event,archive);
        live.set(event.marker,event);
      } else {
        if (live.get(event.login.marker) !== event.login) fail();
        revokeLogin(db,event,archive,anchor.lookupKeyId);
        live.delete(event.login.marker);
      }
      events.delete(id);
      closed = false;
    },
    logins() {
      check();
      return Array.from(live.values(), ({created,expires}) => ({created,expires}));
    },
    finish() {
      check();
      closed = true;
      if (events.size) fail();
    },
  });
}
