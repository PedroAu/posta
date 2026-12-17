import assert from 'node:assert/strict';
import crypto, {randomBytes, randomUUID} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {AUTH_SESSION_SCHEMA_SQL, AUTH_FINGERPRINT_SCHEMA_SQL} from '../server/auth-session-schema.mjs';
import {hashPasswordCredential} from '../server/password-credential.mjs';
import {openOwnerSessionProfile, closeOwnerSessionProfile} from '../server/intake/owner-session-profile.mjs';
import {
  prepareOwnerLogin, inspectPreparedOwnerLogin, applyOwnerLogin, discardPreparedOwnerLogin,
  inspectOwnerLogout, applyOwnerLogout,
} from '../server/intake/owner-session-domain.mjs';
import {pinSnapshots} from './helpers/owner-revision-pinned.mjs';
import {snapshots} from './helpers/owner-revision-snapshots.mjs';

const now = 1800000000000;
async function fixture(t) {
  const keys = {issueKey:randomBytes(32), lookupKey:randomBytes(32)};
  const {target, selection:archive} = await pinSnapshots(t, await snapshots(t), undefined, keys);
  const selection = {archive, activeMainDev:'0', activeMainIno:'3'};
  const profile = openOwnerSessionProfile({anchorBytes:target.anchorBytes, selection, ...keys});
  t.after(() => closeOwnerSessionProfile(profile));
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE sessions(token TEXT PRIMARY KEY,user TEXT,expires INTEGER);
    CREATE TABLE tenants(id TEXT PRIMARY KEY,name TEXT,demo INTEGER);
    CREATE TABLE users(id TEXT PRIMARY KEY,tenant TEXT,email TEXT,name TEXT,password TEXT);`);
  db.exec(AUTH_SESSION_SCHEMA_SQL + AUTH_FINGERPRINT_SCHEMA_SQL);
  const email = 'owner@example.invalid', password = randomUUID();
  db.prepare("INSERT INTO tenants VALUES(?,'Tenant',0)").run(archive.tenantId);
  db.prepare("INSERT INTO users VALUES(?,?,?,'Owner',?)").run(archive.actor, archive.tenantId, email, hashPasswordCredential(password));
  const request = {operation:'auth.login', operationId:randomUUID(), session:'', payload:{email,password}};
  const prepare = () => prepareOwnerLogin(profile, db, request, () => now, () => true);
  return {profile, db, request, prepare};
}

// Observe the exact buffer retained as expected.passwordBytes without a
// production hook. Every recheck compares a fresh candidate copy against it,
// so the builtin timingSafeEqual binding sees that object as its second
// argument. The test restores the original binding before it ends.
function observeRetainedPasswordBytes(t, db) {
  const stored = Buffer.from(db.prepare('SELECT password FROM users').get().password, 'utf8');
  const original = crypto.timingSafeEqual;
  const seen = new Set();
  crypto.timingSafeEqual = function (left, right) {
    if (Buffer.isBuffer(right) && right.length === stored.length && right.equals(stored)) seen.add(right);
    return original.call(this, left, right);
  };
  syncBuiltinESMExports();
  t.after(() => {
    crypto.timingSafeEqual = original;
    syncBuiltinESMExports();
  });
  return async pending => {
    const before = new Set(seen);
    const outcome = await Promise.allSettled([pending()]);
    const added = [...seen].filter(bytes => !before.has(bytes));
    assert.equal(added.length, 1);
    return {bytes:added[0], outcome:outcome[0]};
  };
}

const zeroed = bytes => bytes.length > 0 && bytes.every(byte => byte === 0);

test('V5 inspection reads only, preserves an unseen login and consumes a confirmed replay', async t => {
  const {profile, db, request, prepare} = await fixture(t);
  const prepared = await prepare();
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, prepared, now), {status:503});
  db.exec('PRAGMA query_only=ON; BEGIN');
  assert.equal(inspectPreparedOwnerLogin(profile, db, prepared, now), null);
  db.exec('ROLLBACK; PRAGMA query_only=OFF; BEGIN IMMEDIATE');
  const result = applyOwnerLogin(profile, db, prepared, now);
  assert.equal(result.replayed, false);
  assert.throws(() => applyOwnerLogin(profile, db, prepared, now), {status:503});
  db.exec('COMMIT');
  const replay = await prepare(), expired = await prepare();
  const {token, expiresAt} = result.cookie;
  const out = {operation:'auth.logout', operationId:randomUUID(), session:token, payload:{}};
  assert.throws(() => inspectOwnerLogout(profile, db, out, now), {status:503});
  db.exec('PRAGMA query_only=ON; BEGIN');
  assert.deepEqual(inspectPreparedOwnerLogin(profile, db, replay, now), {...result, replayed:true});
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, replay, now), {status:503});
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, expired, expiresAt), {status:401});
  assert.throws(() => inspectOwnerLogout(profile, db, out, expiresAt), {status:401});
  assert.throws(() => inspectOwnerLogout(profile, db, {...out, operationId:request.operationId}, now), {status:409});
  assert.equal(inspectOwnerLogout(profile, db, out, now), null);
  db.exec('ROLLBACK; PRAGMA query_only=OFF; BEGIN IMMEDIATE');
  db.exec("INSERT INTO sessions SELECT 'other',user,expires FROM sessions");
  db.prepare(`INSERT INTO login_operations
    SELECT ?,tenant,user_id,request_fingerprint,'other',state,expires,created FROM login_operations`).run(randomUUID());
  assert.throws(() => inspectOwnerLogout(profile, db, out, now), {status:409});
  db.exec('ROLLBACK; BEGIN IMMEDIATE');
  assert.deepEqual(applyOwnerLogout(profile, db, out, now+1), {replayed:false});
  db.exec('COMMIT; PRAGMA query_only=ON; BEGIN');
  assert.deepEqual(inspectOwnerLogout(profile, db, out, now+1), {replayed:true});
  assert.throws(() => inspectOwnerLogout(profile, db, out, now), {status:409});
  assert.throws(() => inspectOwnerLogout(profile, db, {...out, session:'f'.repeat(64)}, now+1), {status:409});
  assert.throws(() => inspectOwnerLogout(profile, db, {...out, operationId:randomUUID()}, now+1), {status:409});
  db.exec('ROLLBACK');
  await assert.rejects(prepare(), {status:409});
});

test('V5 reservations cannot reuse a discarded login or bypass a changed credential or operation', async t => {
  const {profile, db, prepare} = await fixture(t);
  const discarded = await prepare(), changed = await prepare(), first = await prepare(), second = await prepare();
  db.exec('BEGIN');
  for (const prepared of [discarded, changed, first, second]) {
    assert.equal(inspectPreparedOwnerLogin(profile, db, prepared, now), null);
  }
  db.exec('ROLLBACK');
  discardPreparedOwnerLogin(discarded);
  discardPreparedOwnerLogin(discarded);
  db.exec('BEGIN IMMEDIATE');
  assert.throws(() => applyOwnerLogin(profile, db, discarded, now), {status:503});
  db.exec("UPDATE users SET password='changed'");
  assert.throws(() => applyOwnerLogin(profile, db, changed, now), {status:401});
  db.exec('ROLLBACK; BEGIN IMMEDIATE');
  assert.throws(() => applyOwnerLogin(profile, db, changed, now), {status:503});
  assert.equal(applyOwnerLogin(profile, db, first, now).replayed, false);
  assert.throws(() => applyOwnerLogin(profile, db, second, now), {status:409});
  db.exec('ROLLBACK');
});

test('V5 zero-fills the retained password bytes once a prepared login is consumed, discarded or refused', async t => {
  const {profile, db, request, prepare} = await fixture(t);
  const observe = observeRetainedPasswordBytes(t, db);
  const prepared = async () => {
    const {bytes, outcome} = await observe(prepare);
    assert.equal(outcome.status, 'fulfilled');
    assert.equal(zeroed(bytes), false);
    return {bytes, prepared:outcome.value};
  };

  // Inspection keeps an unseen login for the writer, then discard wipes it.
  const unseen = await prepared();
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, unseen.prepared, now), {status:503});
  assert.equal(zeroed(unseen.bytes), false);
  db.exec('BEGIN');
  assert.equal(inspectPreparedOwnerLogin(profile, db, unseen.prepared, now), null);
  db.exec('ROLLBACK');
  assert.equal(zeroed(unseen.bytes), false);
  discardPreparedOwnerLogin(unseen.prepared);
  assert.equal(zeroed(unseen.bytes), true);
  db.exec('BEGIN');
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, unseen.prepared, now), {status:503});
  db.exec('ROLLBACK');

  // A committed login and a losing duplicate are both wiped by the writer path.
  const first = await prepared(), duplicate = await prepared();
  db.exec('BEGIN IMMEDIATE');
  const issued = applyOwnerLogin(profile, db, first.prepared, now);
  assert.equal(zeroed(first.bytes), true);
  db.exec('COMMIT; BEGIN IMMEDIATE');
  assert.throws(() => applyOwnerLogin(profile, db, duplicate.prepared, now), {status:409});
  assert.equal(zeroed(duplicate.bytes), true);
  db.exec('ROLLBACK');

  // A replay is consumed by inspection itself, as is an expired replay.
  const replay = await prepared(), expired = await prepared();
  db.exec('BEGIN');
  assert.deepEqual(inspectPreparedOwnerLogin(profile, db, replay.prepared, now), {...issued, replayed:true});
  assert.equal(zeroed(replay.bytes), true);
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, expired.prepared, issued.cookie.expiresAt), {status:401});
  assert.equal(zeroed(expired.bytes), true);
  db.exec('ROLLBACK');

  // A changed credential refuses inspection and wipes the retained copy.
  const changed = await prepared();
  db.exec("BEGIN; UPDATE users SET password='changed'");
  assert.throws(() => inspectPreparedOwnerLogin(profile, db, changed.prepared, now), {status:401});
  assert.equal(zeroed(changed.bytes), true);
  db.exec('ROLLBACK');

  // A wrong password fails derivation after the first recheck. Nothing is retained.
  const wrong = {...request, payload:{...request.payload, password:randomUUID()}};
  const refused = await observe(() => prepareOwnerLogin(profile, db, wrong, () => now, () => true));
  assert.equal(refused.outcome.status, 'rejected');
  assert.match(refused.outcome.reason.message, /indisponível/);
  assert.equal(zeroed(refused.bytes), true);
});
