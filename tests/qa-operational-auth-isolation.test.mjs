import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {AUTH_FINGERPRINT_SCHEMA_SQL, AUTH_SESSION_SCHEMA_SQL} from '../server/auth-session-schema.mjs';
import {hashPasswordCredential} from '../server/password-credential.mjs';
import {
  applyOperationalAuthRequest,
  captureOperationalAuthRequest,
  discardOperationalAuthPassword,
  inspectOperationalAuthRequest,
  newOperationalSessionMaterial,
  operationalLogoutFingerprint,
  readOperationalLoginCandidate,
  verifyOperationalLoginPassword,
} from '../server/intake/operational-auth-domain.mjs';

test('operações de autenticação preservam isolamento de tenant e tombstone em repetição', async () => {
  const db = new DatabaseSync(':memory:');
  const key = Buffer.alloc(32, 7);
  const anchor = {installationId:'fixture', tenantId:'tenant-a', ownerEmail:'owner@example.invalid'};
  const password = 'senha-sintetica-de-teste';
  const request = (operation, operationId, session, payload) =>
    captureOperationalAuthRequest({operation, operationId, session, payload});
  try {
    db.exec('PRAGMA recursive_triggers=ON; CREATE TABLE tenants(id TEXT PRIMARY KEY,name TEXT,demo INTEGER,settings TEXT); CREATE TABLE users(id TEXT PRIMARY KEY,tenant TEXT,email TEXT,name TEXT,password TEXT); CREATE TABLE sessions(token TEXT PRIMARY KEY,user TEXT,expires INTEGER);' + AUTH_SESSION_SCHEMA_SQL + AUTH_FINGERPRINT_SCHEMA_SQL);
    const tenant = db.prepare('INSERT INTO tenants VALUES(?,?,?,?)');
    tenant.run('tenant-a','A',0,'{}');
    tenant.run('tenant-b','B',0,'{}');
    const user = db.prepare('INSERT INTO users VALUES(?,?,?,?,?)');
    user.run('owner-a','tenant-a',anchor.ownerEmail,'Owner A',hashPasswordCredential(password));
    user.run('owner-b','tenant-b',anchor.ownerEmail,'Owner B',hashPasswordCredential(password));
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run('foreign-fixture-session','owner-b',Date.now()+60000);
    const foreign = request('auth.inspect',randomUUID(),'foreign-fixture-session',{});
    assert.throws(() => inspectOperationalAuthRequest(db,anchor,foreign,null,null), error => error.status === 403);
    const foreignLogout = request('auth.logout',randomUUID(),'foreign-fixture-session',{});
    const foreignFingerprint = operationalLogoutFingerprint(foreignLogout,'fixture-key',key);
    assert.throws(() => inspectOperationalAuthRequest(db,anchor,foreignLogout,null,foreignFingerprint), error => error.status === 403);
    assert.equal(db.prepare('SELECT count(*) AS n FROM logout_operations').get().n,0);

    const login = request('auth.login',randomUUID(),'',{email:anchor.ownerEmail,password});
    const candidate = readOperationalLoginCandidate(db,anchor,login);
    assert.equal(candidate.id,'owner-a');
    assert.equal(await verifyOperationalLoginPassword(login,candidate),true);
    const sanitized = discardOperationalAuthPassword(login);
    db.exec('BEGIN');
    const first = applyOperationalAuthRequest(db,anchor,sanitized,candidate,newOperationalSessionMaterial(),null);
    db.exec('COMMIT');
    const logout = request('auth.logout',randomUUID(),first.cookie.token,{});
    const fingerprint = operationalLogoutFingerprint(logout,'fixture-key',key);
    db.exec('BEGIN');
    applyOperationalAuthRequest(db,anchor,logout,null,null,fingerprint);
    db.exec('COMMIT');
    assert.deepEqual(inspectOperationalAuthRequest(db,anchor,logout,null,fingerprint),{ok:true});
    assert.throws(() => inspectOperationalAuthRequest(db,anchor,sanitized,candidate,null), error => error.status === 409);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE user=?').get('owner-a').n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM sessions WHERE user=?').get('owner-b').n,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM login_operations').get().n,1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM logout_operations').get().n,1);
  } finally {
    key.fill(0);
    db.close();
  }
});
