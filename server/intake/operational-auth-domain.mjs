import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {capturePlainData} from '../plain-data.mjs';
import {findSessionUser,publicSessionUser,SESSION_USER_SQL} from '../session-identity.mjs';
import {verifyPasswordCredential} from '../password-credential.mjs';
import {validOperationalOwnerEmail} from './operational-consent-domain.mjs';
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const fail=status=>{throw Object.assign(new Error('Autenticação indisponível.'),{status});};
const hash=value=>createHash('sha256').update(value).digest('hex');
const dummyCredential='0'.repeat(32)+':'+ '0'.repeat(128);
export const AUTH_USER_SQL='SELECT u.id,u.tenant,u.name,u.email,u.password,typeof(u.password) password_type,CAST(u.password AS BLOB) password_bytes,t.demo,t.name workspace FROM users u JOIN tenants t ON t.id=u.tenant WHERE u.email=? AND u.tenant=? LIMIT 2';
const LOGIN_SQL='SELECT * FROM login_operations WHERE operation_id=?';
const SESSION_SQL='SELECT token,user,expires FROM sessions WHERE token=?';
const LOGOUT_SQL='SELECT o.*,k.key_id,k.state FROM logout_operations o LEFT JOIN logout_operation_keys k ON k.operation_id=o.operation_id WHERE o.operation_id=?';
const TOKEN_USER_SQL='SELECT u.id,u.tenant,u.email,t.demo FROM sessions s JOIN users u ON u.id=s.user JOIN tenants t ON t.id=u.tenant WHERE s.token=? LIMIT 2';
export const operationalAuthStatements=Object.freeze([
 [AUTH_USER_SQL,'all'],[LOGIN_SQL,'get'],[SESSION_SQL,'get'],[LOGOUT_SQL,'get'],[TOKEN_USER_SQL,'all'],[SESSION_USER_SQL,'get'],
 ['INSERT INTO sessions(token,user,expires) VALUES(?,?,?)','run'],
 ["INSERT INTO login_operations VALUES(?,?,?,?,?,'active',?,?)",'run'],
 ['DELETE FROM sessions WHERE token=?','run'],
 ['INSERT INTO logout_operations VALUES(?,?,?,?,?)','run'],
 ["INSERT INTO logout_operation_keys VALUES(?,?,'confirmed')",'run'],
]);
function exact(value,fields){const data=capturePlainData(value,fields);if(Object.keys(data).length!==fields.length)fail(400);return data;}
export function captureOperationalAuthRequest(value){try{
 const request=exact(value,['operation','operationId','session','payload']);
 if(!['auth.inspect','auth.login','auth.logout'].includes(request.operation)||typeof request.operationId!=='string'||!uuid.test(request.operationId)||typeof request.session!=='string'||Buffer.byteLength(request.session)>4096)fail(400);
 const login=request.operation==='auth.login',payload=exact(request.payload,login?['email','password']:[]);
 if(login&&(typeof payload.email!=='string'||!validOperationalOwnerEmail(payload.email.toLowerCase())||typeof payload.password!=='string'||Array.from(payload.password).length>200))fail(400);
 return Object.freeze({...request,payload:Object.freeze(login?{email:payload.email.toLowerCase(),password:payload.password}:{})});
 }catch{fail(400);}}
function owner(anchor,user){
 if(!validOperationalOwnerEmail(anchor.ownerEmail))fail(503);
 return !!user&&user.tenant===anchor.tenantId&&user.demo===0&&typeof user.email==='string'&&user.email.toLowerCase()===anchor.ownerEmail;
}
export function readOperationalLoginCandidate(db,anchor,request){
 const rows=db.prepare(AUTH_USER_SQL).all(request.payload.email,anchor.tenantId);if(rows.length>1)fail(503);
 const user=rows[0];if(!owner(anchor,user))return null;
 if(user.password_type!=='text'||!(user.password_bytes instanceof Uint8Array)||!Buffer.from(user.password,'utf8').equals(Buffer.from(user.password_bytes)))fail(503);
 return Object.freeze({...user,password_bytes:Buffer.from(user.password_bytes)});
}
export async function verifyOperationalLoginPassword(request,candidate){
 const saved=candidate?.password,wellFormed=typeof saved==='string'&&/^[^:]+:[a-fA-F0-9]{128}$/.test(saved);
 const valid=await verifyPasswordCredential(request.payload.password,wellFormed?saved:dummyCredential);
 return !!candidate&&wellFormed&&valid;
}
export function discardOperationalAuthPassword(request){return Object.freeze({...request,payload:Object.freeze({email:request.payload.email})});}
export function recheckOperationalLoginCandidate(db,anchor,request,expected){
 const current=readOperationalLoginCandidate(db,anchor,request);
 if(!current||!expected||current.id!==expected.id||current.tenant!==expected.tenant||current.email!==expected.email||current.password_bytes.length!==expected.password_bytes.length||!timingSafeEqual(current.password_bytes,expected.password_bytes))fail(401);
 return current;
}
function loginResult(db,anchor,request,user,now){
 const op=db.prepare(LOGIN_SQL).get(request.operationId);if(!op)return null;
 if(op.tenant!==anchor.tenantId||op.user_id!==user.id)fail(404);
 if(op.request_fingerprint!==hash(JSON.stringify(['posta/login-request/v1',request.payload.email])))fail(409);
 const session=op.session_token===null?null:db.prepare(SESSION_SQL).get(op.session_token);
 if(op.state!=='active'||!session||session.user!==user.id||session.expires!==op.expires||session.expires<=now)fail(409);
 return Object.freeze({ok:true,cookie:Object.freeze({token:session.token,expiresAt:session.expires})});
}
function logoutIdentity(db,anchor,request){
 const users=db.prepare(TOKEN_USER_SQL).all(request.session);if(users.length>1)fail(503);
 const user=users[0];if(user&&!owner(anchor,user))fail(403);return user;
}
export function inspectOperationalAuthRequest(db,anchor,request,candidate,authFingerprint,now=Date.now()){
 if(request.operation==='auth.inspect'){
  const user=findSessionUser(db,request.session,now);if(user&&!owner(anchor,user))fail(403);
  return Object.freeze({user:publicSessionUser(user),demoAvailable:false,registrationAvailable:false});
 }
 if(request.operation==='auth.login')return loginResult(db,anchor,request,recheckOperationalLoginCandidate(db,anchor,request,candidate),now);
 logoutIdentity(db,anchor,request);
 const op=db.prepare(LOGOUT_SQL).get(request.operationId);if(!op)return null;
 if(!authFingerprint||op.key_id!==authFingerprint.keyId||op.state!=='confirmed'||op.request_fingerprint!==authFingerprint.value)fail(409);
 return Object.freeze({ok:true});
}
export function operationalLogoutFingerprint(request,keyId,key){
 if(!(key instanceof Uint8Array)||key.byteLength!==32||typeof keyId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(keyId))fail(503);
 const token=Buffer.from(request.session,'utf8'),length=Buffer.alloc(4);length.writeUInt32BE(token.length);
 try{return Object.freeze({keyId,value:createHmac('sha256',key).update('posta/auth/logout-token-fingerprint/v1').update(Buffer.from([0,token.length===0?0:1])).update(length).update(token).digest('hex')});}finally{token.fill(0);}
}
export function operationalAuthAuthorityId(anchor,request){return hash(JSON.stringify(['posta/auth-session-operation/v1',anchor.installationId,anchor.tenantId,request.operation,request.operationId]));}
export function newOperationalSessionMaterial(){return Object.freeze({token:randomBytes(32).toString('hex'),expiresAt:Date.now()+7*86400000});}
export function applyOperationalAuthRequest(tx,anchor,request,candidate,material,authFingerprint){
 if(tx.isTransaction!==true)fail(503);
 const now=Date.now(),prior=inspectOperationalAuthRequest(tx,anchor,request,candidate,authFingerprint,now);if(prior!==null)return prior;
 const stamp=new Date(now).toISOString();
 if(request.operation==='auth.login'){
  const user=recheckOperationalLoginCandidate(tx,anchor,request,candidate);
  if(!material||material.expiresAt<=now)fail(503);
  tx.prepare('INSERT INTO sessions(token,user,expires) VALUES(?,?,?)').run(material.token,user.id,material.expiresAt);
  tx.prepare("INSERT INTO login_operations VALUES(?,?,?,?,?,'active',?,?)").run(request.operationId,user.tenant,user.id,hash(JSON.stringify(['posta/login-request/v1',request.payload.email])),material.token,material.expiresAt,stamp);
  return Object.freeze({ok:true,cookie:Object.freeze({token:material.token,expiresAt:material.expiresAt})});
 }
 const user=logoutIdentity(tx,anchor,request);
 tx.prepare('DELETE FROM sessions WHERE token=?').run(request.session);
 if(!authFingerprint)fail(503);
 tx.prepare('INSERT INTO logout_operations VALUES(?,?,?,?,?)').run(request.operationId,authFingerprint.value,user?.tenant??null,user?.id??null,stamp);
 tx.prepare("INSERT INTO logout_operation_keys VALUES(?,?,'confirmed')").run(request.operationId,authFingerprint.keyId);
 return Object.freeze({ok:true});
}
