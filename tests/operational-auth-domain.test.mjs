import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {AUTH_SESSION_SCHEMA_SQL,AUTH_FINGERPRINT_SCHEMA_SQL} from '../server/auth-session-schema.mjs';
import {hashPasswordCredential} from '../server/password-credential.mjs';
import {captureOperationalAuthRequest,readOperationalLoginCandidate,verifyOperationalLoginPassword,discardOperationalAuthPassword,recheckOperationalLoginCandidate,inspectOperationalAuthRequest,applyOperationalAuthRequest,newOperationalSessionMaterial,operationalLogoutFingerprint} from '../server/intake/operational-auth-domain.mjs';
const anchor={ownerEmail:'owner@example.invalid',tenantId:'tenant',installationId:'installation'};
const secret='sintetica-nenhum-servico-externo';
function fixture(){const db=new DatabaseSync(':memory:');db.exec('PRAGMA recursive_triggers=ON;CREATE TABLE tenants(id TEXT PRIMARY KEY,name TEXT,demo INTEGER,settings TEXT);CREATE TABLE users(id TEXT PRIMARY KEY,tenant TEXT,email TEXT,name TEXT,password TEXT);CREATE TABLE sessions(token TEXT PRIMARY KEY,user TEXT,expires INTEGER);'+AUTH_SESSION_SCHEMA_SQL+AUTH_FINGERPRINT_SCHEMA_SQL);db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('tenant','Workspace',0,'{}');db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('actor','tenant',anchor.ownerEmail,'Owner',hashPasswordCredential(secret));return db;}
const request=(operation,payload={},session='')=>captureOperationalAuthRequest({operation,operationId:randomUUID(),session,payload});
const attempt=()=>request('auth.login',{email:anchor.ownerEmail,password:secret});
test('KDF runs outside transaction and owner/password/tenant drift cannot mint a session',async()=>{
 for(const sql of ["UPDATE users SET password='changed'","UPDATE users SET tenant='different'","UPDATE users SET email='changed@example.invalid'","UPDATE tenants SET demo=1"]){
  const db=fixture();try{const req=attempt(),candidate=readOperationalLoginCandidate(db,anchor,req);assert.equal(db.isTransaction,false);const pending=verifyOperationalLoginPassword(req,candidate);db.exec(sql);assert.equal(await pending,true);assert.throws(()=>recheckOperationalLoginCandidate(db,anchor,discardOperationalAuthPassword(req),candidate),error=>error.status===401);assert.equal(db.prepare('SELECT count(*) n FROM sessions').get().n,0);candidate.password_bytes.fill(0);}finally{db.close();}
 }
 const db=fixture();try{const req=request('auth.login',{email:'absent@example.invalid',password:secret});assert.equal(readOperationalLoginCandidate(db,anchor,req),null);assert.equal(await verifyOperationalLoginPassword(req,null),false);}finally{db.close();}
});
test('session expiry and replacement revoke result references without erasing login tombstones',async()=>{
 for(const replacement of [false,true]){const db=fixture();try{
  const req=attempt(),candidate=readOperationalLoginCandidate(db,anchor,req);assert.equal(await verifyOperationalLoginPassword(req,candidate),true);const sanitized=discardOperationalAuthPassword(req),material=newOperationalSessionMaterial();db.exec('BEGIN');applyOperationalAuthRequest(db,anchor,sanitized,candidate,material);db.exec('COMMIT');
  assert.throws(()=>inspectOperationalAuthRequest(db,anchor,sanitized,candidate,null,material.expiresAt),error=>error.status===409);
  if(replacement)db.prepare('INSERT OR REPLACE INTO sessions VALUES(?,?,?)').run(material.token,'actor',material.expiresAt+1);else db.prepare('UPDATE sessions SET expires=? WHERE token=?').run(material.expiresAt-1,material.token);
  assert.equal(db.prepare('SELECT state FROM login_operations').get().state,'revoked');assert.equal(db.prepare('SELECT session_token FROM login_operations').get().session_token,null);
  assert.throws(()=>inspectOperationalAuthRequest(db,anchor,sanitized,candidate),error=>error.status===409);
 }finally{db.close();}}
});
test('logout fingerprints are keyed, framed, private and stable across restart generations',()=>{
 const req=request('auth.logout',{},'legacy-low-entropy'),key=Buffer.alloc(32,17),one=operationalLogoutFingerprint(req,'persistent-key',key);
 assert.equal(one.value,operationalLogoutFingerprint({...req,operationId:randomUUID()},'persistent-key',Buffer.from(key)).value);
 assert.notEqual(one.value,createHash('sha256').update(req.session).digest('hex'));assert.notEqual(one.value,operationalLogoutFingerprint(req,'persistent-key',Buffer.alloc(32,18)).value);
 assert.notEqual(one.value,operationalLogoutFingerprint({...req,session:''},'persistent-key',key).value);assert.throws(()=>operationalLogoutFingerprint(req,'persistent-key',Buffer.alloc(0)));
 const db=fixture();try{db.exec('BEGIN');applyOperationalAuthRequest(db,anchor,req,null,null,one);db.exec('COMMIT');assert.deepEqual(inspectOperationalAuthRequest(db,anchor,req,null,one),{ok:true});assert.throws(()=>inspectOperationalAuthRequest(db,anchor,req,null,{...one,keyId:'different-key'}),error=>error.status===409);assert.throws(()=>inspectOperationalAuthRequest(db,anchor,{...req,session:'other'},null,operationalLogoutFingerprint({...req,session:'other'},'persistent-key',key)),error=>error.status===409);assert.equal(JSON.stringify(db.prepare('SELECT * FROM logout_operations').get()).includes(req.session),false);}finally{db.close();key.fill(0);}
});

test('0015 preserves an already-applied 0014 logout record and adds no inferred key binding',async()=>{
 const {default:migration}=await import('../server/migrations/0015-operational-auth-fingerprint-key.mjs');const db=new DatabaseSync(':memory:');
 try{db.exec('CREATE TABLE sessions(token TEXT PRIMARY KEY,user TEXT,expires INTEGER);CREATE TABLE users(id TEXT PRIMARY KEY,tenant TEXT);CREATE TABLE tenants(id TEXT PRIMARY KEY,demo INTEGER);'+AUTH_SESSION_SCHEMA_SQL);db.prepare('INSERT INTO logout_operations VALUES(?,?,?,?,?)').run(randomUUID(),'f'.repeat(64),null,null,'2026-12-03T00:00:00.000Z');const before=db.prepare('SELECT * FROM logout_operations').all();db.exec('BEGIN');migration.up(db);db.exec('COMMIT');assert.deepEqual(db.prepare('SELECT * FROM logout_operations').all(),before);assert.equal(db.prepare('SELECT count(*) n FROM logout_operation_keys').get().n,0);}finally{db.close();}
});
