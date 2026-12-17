import {timingSafeEqual} from 'node:crypto';
import {types} from 'node:util';
import {captureOperationalAuthRequest, readOperationalLoginCandidate} from './operational-auth-domain.mjs';
import {deriveOwnerLoginToken, ownerSessionContext, ownerSessionFingerprint,
  ownerSessionMarker, ownerSessionReference} from './owner-session-profile.mjs';

const hex = /^[a-f0-9]{64}$/;
const sessionLifetime = 7 * 86400000;
const preparedLogins = new WeakMap();
const loginById = 'SELECT * FROM login_operations WHERE operation_id=?';
const loginByMarker = 'SELECT * FROM login_operations WHERE session_token=?';
const loginByFingerprint = 'SELECT * FROM login_operations WHERE request_fingerprint=? LIMIT 2';
const logoutById = 'SELECT * FROM logout_operations WHERE operation_id=?';
const logoutByReference = 'SELECT * FROM logout_operations WHERE request_fingerprint=? LIMIT 2';
const logoutKey = 'SELECT key_id,state FROM logout_operation_keys WHERE operation_id=?';
const sessionByMarker = 'SELECT user,expires FROM sessions WHERE token=?';
const ownerById = 'SELECT u.id,u.tenant,u.email,t.demo FROM users u JOIN tenants t ON t.id=u.tenant WHERE u.id=?';

function fail(status = 503) {
  throw Object.assign(new Error('Autenticação indisponível.'), {status});
}

function readNow(value) {
  if (!Number.isSafeInteger(value) || value < 0 || value + sessionLifetime > 8640000000000000) fail();
  return value;
}

function creationTime(value) {
  if (typeof value !== 'string') fail();
  const milliseconds = Date.parse(value);
  if (!Number.isSafeInteger(milliseconds) || new Date(milliseconds).toISOString() !== value) fail();
  return readNow(milliseconds);
}

function issuedAt(login) {
  const created = creationTime(login.created);
  if (login.expires !== created + sessionLifetime) fail(409);
  return created;
}

function equalDigest(left, right) {
  return typeof left === 'string' && typeof right === 'string' && hex.test(left) && hex.test(right) &&
    timingSafeEqual(Buffer.from(left, 'hex'), Buffer.from(right, 'hex'));
}

function readToken(token) {
  if (typeof token !== 'string' || !hex.test(token)) fail(401);
  return token;
}

function readMarker(marker) {
  if (typeof marker !== 'string') fail(409);
  const reference = marker.slice(-64);
  if (!hex.test(reference) || marker !== ownerSessionMarker(reference)) fail(409);
  return reference;
}

function sameOwner({archive}, row) {
  return row?.tenant === archive.tenantId && row.user_id === archive.actor;
}

function ownerUser({anchor, selection}, user) {
  return user?.id === selection.archive.actor && user.tenant === selection.archive.tenantId &&
    user.demo === 0 && typeof user.email === 'string' && user.email.toLowerCase() === anchor.ownerEmail;
}

function loginCandidate(db, context, request, expected) {
  const candidate = readOperationalLoginCandidate(db, context.anchor, request);
  if (!ownerUser(context, candidate) || (expected && (
    candidate.email !== expected.email || candidate.password_bytes.length !== expected.passwordBytes.length ||
    !timingSafeEqual(candidate.password_bytes, expected.passwordBytes)
  ))) {
    candidate?.password_bytes.fill(0);
    fail(401);
  }
  return candidate;
}

function activeSession(profile, db, context, login, reference, now) {
  const marker = ownerSessionMarker(reference);
  const fingerprint = ownerSessionFingerprint(profile, reference);
  if (!sameOwner(context.selection, login) || login.state !== 'active' || login.session_token !== marker ||
      !equalDigest(login.request_fingerprint, fingerprint) || db.prepare(loginByFingerprint).all(fingerprint).length !== 1 ||
      db.prepare(logoutByReference).get(reference) || db.prepare(logoutById).get(login.operation_id) ||
      db.prepare(logoutKey).get(login.operation_id)) fail(409);
  const session = db.prepare(sessionByMarker).get(marker);
  if (!session || session.user !== login.user_id || !Number.isSafeInteger(session.expires) ||
      session.expires !== login.expires || session.expires <= now || issuedAt(login) > now) fail(401);
  if (!ownerUser(context, db.prepare(ownerById).get(session.user))) fail(401);
  return session;
}

function loginPrior(profile, db, context, operationId, now) {
  if (db.prepare(logoutById).get(operationId) || db.prepare(logoutKey).get(operationId)) fail(409);
  const login = db.prepare(loginById).get(operationId);
  if (!login) return null;
  if (login.state !== 'active') fail(409);
  const reference = readMarker(login.session_token);
  const {expires} = activeSession(profile, db, context, login, reference, now);
  return {reference, expires, created:login.created};
}

function checkPrior(prior, current) {
  if (prior === null && current === null) return;
  if (!prior || !current || !equalDigest(prior.reference, current.reference) ||
      prior.expires !== current.expires || prior.created !== current.created) fail(409);
}

function checkFence(assertFence) {
  if (typeof assertFence !== 'function' || types.isProxy(assertFence) || types.isAsyncFunction(assertFence)) fail();
  const checked = assertFence();
  if (types.isPromise(checked)) Promise.prototype.then.call(checked, undefined, () => {});
  if (checked !== true) fail();
}

export async function prepareOwnerLogin(profile, db, input, now, assertFence) {
  const context = ownerSessionContext(profile);
  const request = captureOperationalAuthRequest(input);
  if (request.operation !== 'auth.login' || request.session !== '') fail(400);
  if (typeof now !== 'function' || db.isTransaction !== false) fail();
  const operationId = request.operationId;
  checkFence(assertFence);
  const issuedAfter = readNow(now());
  const prior = loginPrior(profile, db, context, operationId, issuedAfter);
  const candidate = loginCandidate(db, context, request);
  const expected = {email:candidate.email, passwordBytes:candidate.password_bytes};
  let retained = false;
  try {
    const revalidate = () => {
      if (db.isTransaction !== false) fail();
      checkFence(assertFence);
      const time = readNow(now());
      if (time < issuedAfter) fail();
      loginCandidate(db, context, request, expected).password_bytes.fill(0);
      checkPrior(prior, loginPrior(profile, db, context, operationId, time));
      return true;
    };
    const token = readToken(await deriveOwnerLoginToken(profile,
      {password:request.payload.password, saved:candidate.password, operationId}, revalidate));
    revalidate();
    const reference = ownerSessionReference(profile, token);
    if (prior && !equalDigest(prior.reference, reference)) fail(409);
    const capability = Object.freeze({});
    preparedLogins.set(capability, {profile, operationId, expected, prior, issuedAfter, token, reference, assertFence});
    retained = true;
    return capability;
  } finally {
    if (!retained) expected.passwordBytes.fill(0);
  }
}

function requireOne(statement) {
  if (statement.changes !== 1) fail();
}

export function discardPreparedOwnerLogin(prepared) {
  const entry = preparedLogins.get(prepared);
  preparedLogins.delete(prepared);
  entry?.expected.passwordBytes.fill(0);
}

// Only an unseen login survives inspection. The writer must revalidate it
// in its own transaction after reserving the journal operation.
export function inspectPreparedOwnerLogin(profile, db, prepared, nowMs) {
  return processOwnerLogin(profile, db, prepared, nowMs, false);
}

// The caller owns BEGIN IMMEDIATE, the journal mutation and rollback on error.
export function applyOwnerLogin(profile, db, prepared, nowMs) {
  return processOwnerLogin(profile, db, prepared, nowMs, true);
}

function processOwnerLogin(profile, db, prepared, nowMs, write) {
  const entry = preparedLogins.get(prepared);
  if (!entry || entry.profile !== profile || db.isTransaction !== true) fail();
  preparedLogins.delete(prepared);
  try {
    const context = ownerSessionContext(profile);
    const {expected, operationId, token, reference} = entry;
    const now = readNow(nowMs);
    if (now < entry.issuedAfter) fail();
    checkFence(entry.assertFence);
    loginCandidate(db, context, {payload:{email:context.anchor.ownerEmail}}, expected).password_bytes.fill(0);
    const prior = loginPrior(profile, db, context, operationId, now);
    checkPrior(entry.prior, prior);
    if (prior) return {cookie:{token, expiresAt:prior.expires}, replayed:true};

    const marker = ownerSessionMarker(reference);
    const fingerprint = ownerSessionFingerprint(profile, reference);
    if (db.prepare(sessionByMarker).get(marker) || db.prepare(loginByMarker).get(marker) ||
        db.prepare(loginByFingerprint).get(fingerprint) || db.prepare(logoutByReference).get(reference)) fail(409);
    if (!write) {
      preparedLogins.set(prepared, entry);
      return null;
    }
    const {actor, tenantId} = context.selection.archive;
    const expiresAt = now + sessionLifetime;
    requireOne(db.prepare('INSERT INTO sessions(token,user,expires) VALUES(?,?,?)').run(marker, actor, expiresAt));
    requireOne(db.prepare("INSERT INTO login_operations VALUES(?,?,?,?,?,'active',?,?)").run(operationId,
      tenantId, actor, fingerprint, marker, expiresAt, new Date(now).toISOString()));
    activeSession(profile, db, context, db.prepare(loginById).get(operationId), reference, now);
    return {cookie:{token, expiresAt}, replayed:false};
  } finally {
    if (!preparedLogins.has(prepared)) entry.expected.passwordBytes.fill(0);
  }
}

function sessionLogin(profile, db, context, reference, now) {
  const login = db.prepare(loginByMarker).get(ownerSessionMarker(reference));
  if (!login) fail(401);
  activeSession(profile, db, context, login, reference, now);
  return login;
}

export function ownerSessionExpiry(profile, db, token, nowMs) {
  const context = ownerSessionContext(profile);
  return sessionLogin(profile, db, context, ownerSessionReference(profile, readToken(token)), readNow(nowMs)).expires;
}

export function requireOwnerSession(profile, db, token, nowMs) {
  ownerSessionExpiry(profile,db,token,nowMs);
  return true;
}

function assertRevoked(db, context, reference, fingerprint, logoutTime, operationId) {
  const logins = db.prepare(loginByFingerprint).all(fingerprint);
  const login = logins[0];
  if (logins.length !== 1 || !sameOwner(context.selection, login) || login.state !== 'revoked' ||
      login.session_token !== null || (operationId !== undefined && login.operation_id !== operationId) ||
      !Number.isSafeInteger(login.expires) || issuedAt(login) > logoutTime ||
      login.expires <= logoutTime || db.prepare(sessionByMarker).get(ownerSessionMarker(reference))) fail(409);
}

export function inspectOwnerLogout(profile, db, input, nowMs) {
  return processOwnerLogout(profile, db, input, nowMs, false);
}

export function applyOwnerLogout(profile, db, input, nowMs) {
  return processOwnerLogout(profile, db, input, nowMs, true);
}

function processOwnerLogout(profile, db, input, nowMs, write) {
  if (db.isTransaction !== true) fail();
  const context = ownerSessionContext(profile);
  const request = captureOperationalAuthRequest(input);
  if (request.operation !== 'auth.logout') fail(400);
  const {operationId} = request;
  const now = readNow(nowMs);
  const reference = ownerSessionReference(profile, readToken(request.session));
  const fingerprint = ownerSessionFingerprint(profile, reference);
  if (db.prepare(loginById).get(operationId)) fail(409);
  const prior = db.prepare(logoutById).get(operationId);
  const key = db.prepare(logoutKey).get(operationId);
  const references = db.prepare(logoutByReference).all(reference);
  if (prior) {
    if (!sameOwner(context.selection, prior) || !equalDigest(prior.request_fingerprint, reference) ||
        key?.state !== 'confirmed' || key.key_id !== context.anchor.lookupKeyId ||
        references.length !== 1 || references[0].operation_id !== operationId) fail(409);
    const logoutTime = creationTime(prior.created);
    if (logoutTime > now) fail(409);
    assertRevoked(db, context, reference, fingerprint, logoutTime);
    return {replayed:true};
  }
  if (key || references.length !== 0) fail(409);
  const login = sessionLogin(profile, db, context, reference, now);
  if (!write) return null;
  requireOne(db.prepare('DELETE FROM sessions WHERE token=?').run(ownerSessionMarker(reference)));
  assertRevoked(db, context, reference, fingerprint, now, login.operation_id);
  const {actor, tenantId} = context.selection.archive;
  requireOne(db.prepare('INSERT INTO logout_operations VALUES(?,?,?,?,?)').run(operationId,
    reference, tenantId, actor, new Date(now).toISOString()));
  requireOne(db.prepare("INSERT INTO logout_operation_keys VALUES(?,?,'confirmed')").run(operationId,
    context.anchor.lookupKeyId));
  return {replayed:false};
}
