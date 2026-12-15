// Story 1.1.2. A private clone for the auth domain only. No HTTP, application
// bootstrap, coordinator, lineage or production path. Never return any data.
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  applyOperationalAuthRequest, captureOperationalAuthRequest, discardOperationalAuthPassword,
  inspectOperationalAuthRequest, newOperationalSessionMaterial, operationalLogoutFingerprint,
  readOperationalLoginCandidate, verifyOperationalLoginPassword,
} from '../../server/intake/operational-auth-domain.mjs';
import { parseColumnMap, typedSyntheticBags } from './legacy-v0-synthetic-harness.mjs';

const owner = { ownerEmail: 'owner@example.invalid', tenantId: 'tenant-fixture' };
const oldKey = 'ab'.repeat(32);
const oldPassword = 'prior-synthetic-password';
const oldSession = 'active-synthetic-session';
const columns = parseColumnMap(readFileSync(new URL(
  '../../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv', import.meta.url), 'utf8'))
  .filter(row => row.source_table !== 'sessions');

function stable(db) {
  return JSON.stringify(typedSyntheticBags(db, columns));
}

function session(db, token) {
  const request = captureOperationalAuthRequest({
    operation: 'auth.inspect', operationId: randomUUID(), session: token, payload: {},
  });
  // Test the legacy token inside its known validity window. Fresh sessions
  // use the same wall clock as newOperationalSessionMaterial().
  const now = token === oldSession ? Date.parse('2026-12-15T12:00:00Z') : Date.now();
  return inspectOperationalAuthRequest(db, owner, request, null, null, now).user;
}

function writeAuth(db, request, candidate, material, fingerprint) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = applyOperationalAuthRequest(db, owner, request, candidate, material, fingerprint);
    db.exec('COMMIT');
    return result;
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
}

async function login(db, operationId, password) {
  const request = captureOperationalAuthRequest({
    operation: 'auth.login', operationId, session: '', payload: { email: owner.ownerEmail, password },
  });
  const candidate = readOperationalLoginCandidate(db, owner, request);
  try {
    assert.ok(!db.isTransaction);
    if (!await verifyOperationalLoginPassword(request, candidate)) return null;
    const redacted = discardOperationalAuthPassword(request);
    return inspectOperationalAuthRequest(db, owner, redacted, candidate, null) ??
      writeAuth(db, redacted, candidate, newOperationalSessionMaterial(), null);
  } finally { candidate?.password_bytes.fill(0); }
}

function noLogin(db) {
  assert.ok(!db.prepare('SELECT 1 FROM sessions').get() && !db.prepare('SELECT 1 FROM login_operations').get());
}

async function exercise(path, { newPassword, newKey }) {
  const id = randomUUID();
  let db = new DatabaseSync(path);
  try {
    const before = stable(db);
    noLogin(db);
    assert.ok(session(db, oldSession) === null);
    if (typeof newKey !== 'string' || !/^[a-f0-9]{64}$/.test(newKey) || newKey === oldKey ||
        !db.prepare(`SELECT 1 FROM meta WHERE key='signing_key' AND typeof(value)='text'
          AND CAST(value AS BLOB)=CAST(? AS BLOB)`).get(newKey)) return 'key_refused';
    assert.ok(await login(db, id, oldPassword) === null);
    noLogin(db);
    const first = await login(db, id, newPassword);
    if (!first) {
      noLogin(db);
      return 'password_refused';
    }

    db.close();
    db = new DatabaseSync(path);
    // Replay the same login after a lost reply. The observed token is used
    // only for comparison, never to reconstruct the request.
    assert.ok(await login(db, id, oldPassword) === null);
    const replay = await login(db, id, newPassword);
    const token = replay.cookie.token;
    assert.ok(first.ok && replay.ok && token === first.cookie.token && token !== oldSession);
    assert.ok(db.prepare('SELECT count(*) n FROM sessions').get().n === 1 &&
      db.prepare('SELECT count(*) n FROM login_operations').get().n === 1);
    const user = session(db, token);
    assert.ok(user?.id === 'user-fixture' && user.tenant === owner.tenantId &&
      user.email === owner.ownerEmail && !('password' in user) && session(db, oldSession) === null);

    // Fingerprint material is independent of both meta.signing_key values.
    const logout = captureOperationalAuthRequest({
      operation: 'auth.logout', operationId: randomUUID(), session: token, payload: {},
    });
    const keyId = 'fixture-auth';
    const fingerprint = operationalLogoutFingerprint(logout, keyId, randomBytes(32));
    assert.ok(writeAuth(db, logout, null, null, fingerprint).ok);
    db.close();
    db = new DatabaseSync(path);
    assert.ok(session(db, token) === null && session(db, oldSession) === null);
    assert.ok(inspectOperationalAuthRequest(db, owner, logout, null, fingerprint).ok);
    for (const key of [oldKey, newKey]) {
      const wrong = operationalLogoutFingerprint(logout, keyId, Buffer.from(key, 'hex'));
      assert.throws(() => inspectOperationalAuthRequest(db, owner, logout, null, wrong), { status: 409 });
    }
    await assert.rejects(login(db, id, newPassword), { status: 409 });
    assert.ok(!db.prepare('SELECT 1 FROM sessions').get() &&
      db.prepare("SELECT 1 FROM login_operations WHERE operation_id=? AND state='revoked' AND session_token IS NULL").get(id));
    assert.ok(before === stable(db));
    return 'fixture_only';
  } finally { db.close(); }
}

const root = mkdtempSync(join(tmpdir(), 'posta-v0-access-'));
try {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const bytes = Buffer.from(input.image, 'base64');
  assert.ok(createHash('sha256').update(bytes).digest('hex') === input.targetDigest);
  const path = join(root, 'access.sqlite');
  writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
  process.stdout.write(await exercise(path, input));
} catch {
  process.stdout.write('closed');
  process.exitCode = 1;
} finally { rmSync(root, { recursive: true, force: true }); }
