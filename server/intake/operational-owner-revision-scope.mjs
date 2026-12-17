// One exclusive FD6 reader. V1 and V2 are permanently mode-only.
import {captureTrustedClock} from './supervisor-clock-sample.mjs';
import {parseStrictJson} from './strict-json.mjs';
// A matched transcript does not authenticate the MAIN origin or grant access.
import {createHash, randomBytes} from 'node:crypto';
import {closeSync, fstatSync, readSync, writeSync} from 'node:fs';
import {capturePlainData} from '../plain-data.mjs';
import {captureOwnerRevisionSelection,captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';

const archiveProtocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1';
const liveProtocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2';
const writeProtocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V3';
const requestProtocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_V1';
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^[0-9a-f]{64}$/;
const invocation = /^[0-9a-f]{32}$/;
const inodes = ['senderInode','coordinatorInode','scopeInode'];
const invocations = ['senderInvocationId','coordinatorInvocationId','supervisorInvocationId'];
const fail = () => { throw new Error('Owner revision negotiation unavailable.'); };
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
function exact(input, keys) {
  const value = capturePlainData(input, keys);
  if (Object.keys(value).length !== keys.length) fail();
  return value;
}
function inventory(input) {
  const value = exact(input, ['localGeneration','bootId','releaseSha256',...invocations,...inodes]);
  if (!matches(value.localGeneration,uuid) || !matches(value.bootId,uuid) ||
      !matches(value.releaseSha256,hash) || invocations.some(k=>!matches(value[k],invocation)) ||
      inodes.some(k=>!Number.isSafeInteger(value[k]) || value[k] <= 0) ||
      [invocations,inodes].some(keys=>new Set(keys.map(k=>value[k])).size !== keys.length)) fail();
  return value;
}

// All inputs have already been copied and restricted to ASCII scalar fields.
// Compare the full frame, including the LF, without parsing a peer-supplied object.
function ordered(value) {
  if (value === null || typeof value !== 'object') return value;
  const copy = Object.create(null);
  for (const key of Object.keys(value).sort()) copy[key] = ordered(value[key]);
  return copy;
}
const frame = value => Buffer.from(JSON.stringify(ordered(value))+'\n');
const digest = value => createHash('sha256').update(frame(value)).digest('hex');
const denied = Object.freeze({grant:false,send:false,ack:false,deletePermitted:false});

function pin(input,live,write = false) {
  const keys = ['identity','selection','launcherRequestId','launcherSha256'];
  const data = exact(input,write ? [...keys,'mode','recoveryRequestSha256'] : keys);
  if (write && !(data.mode === 'normal' && data.recoveryRequestSha256 === null ||
    data.mode === 'recovery' && matches(data.recoveryRequestSha256,hash))) fail();
  const identity = inventory(data.identity);
  const protocol = write ? writeProtocol : live ? liveProtocol : archiveProtocol;
  const selection = live ? captureOwnerRevisionLiveSelection(data.selection) : captureOwnerRevisionSelection(data.selection);
  const selectionSha256 = digest(selection);
  const {launcherRequestId,launcherSha256} = data;
  const launcher = {
    protocol,op:'mode',phase:'launcher',requestId:launcherRequestId,mode:write ? data.mode : 'closed',profile:'owner-test-v1',
    ...(write ? {recoveryRequestSha256:data.recoveryRequestSha256} : {}),
    identity,pairVerified:false,...denied,selectionSha256,launcherSha256:null,
  };
  if (!matches(launcherRequestId,invocation) || !matches(launcherSha256,hash) ||
      digest(launcher) !== launcherSha256) fail();
  return {launcher:Object.freeze({...launcher,launcherSha256}), archiveSha256:live ? digest(selection.archive) : selectionSha256};
}

function accept(launcher,requestId,bytes) {
  if (!matches(requestId,invocation) || requestId === launcher.requestId ||
      !Buffer.isBuffer(bytes) || bytes.length > 4096 ||
      !frame({...launcher,phase:'runtime',requestId,pairVerified:true}).equals(bytes)) fail();
  return Object.freeze({mode:launcher.mode,...denied,selectionSha256:launcher.selectionSha256});
}

// For independent transcript verification only. No session or capability.
export function verifyOwnerRevisionTranscript(input,requestId,bytes) {
  return accept(pin(input,false).launcher,requestId,bytes);
}

export function verifyOwnerRevisionLiveTranscript(input,requestId,bytes) {
  return accept(pin(input,true).launcher,requestId,bytes);
}

function inspect(identity) {
  const scope = fstatSync(6,{bigint:true});
  const peer = fstatSync(34,{bigint:true});
  if (!scope.isSocket() || !peer.isSocket() || scope.ino !== BigInt(identity.scopeInode) ||
      peer.ino !== BigInt(identity.coordinatorInode) ||
      process.env.INVOCATION_ID !== identity.coordinatorInvocationId) fail();
}

function readAvailable(buffer) {
  try { return readSync(6,buffer,0,buffer.length,null); }
  catch (error) {
    if (error.code === 'EAGAIN' || error.code === 'EWOULDBLOCK') return -1;
    throw error;
  }
}

// A transcript or a copy of the report cannot substitute for the live channel.
const sessions = new WeakMap();
export function assertClosedOwnerRevisionSelection(session, selection) {
  const validate = sessions.get(session);
  if (!validate) fail();
  validate(selection,false);
}

export function assertClosedOwnerRevisionLiveSelection(session, selection) {
  const validate = sessions.get(session);
  if (!validate) fail();
  validate(selection,true);
}

let attempted = false;
// The pinned launcher passes a nonblocking FD6. FD34 is inspected, never used.
// The caller must terminate the generation on refusal, disconnect or drift.
export function negotiateClosedOwnerRevision(input) {
  return negotiate(input,false);
}

export function negotiateClosedOwnerRevisionLive(input) {
  return negotiate(input,true);
}

export function negotiateOwnerRevisionWrite(input) {
  return negotiate(input,true,true);
}

const writers = new WeakMap();
const grants = new WeakMap();
const maxAge = 60_000_000_000n;
const challenge = () => randomBytes(16).toString('hex');

async function negotiate(input,live,write = false) {
  if (process.platform !== 'linux' || attempted) fail();
  attempted = true;
  const {launcher,archiveSha256} = pin(input,live,write);
  const buffer = Buffer.alloc(4097);
  const state = {busy:false,active:null,revoked:false,spent:false,launcher};
  function revoke() {
    state.revoked = true;
    state.active = null;
    fail();
  }
  function check() {
    if (state.revoked) fail();
    try {
      inspect(launcher.identity);
      if (!state.busy && readAvailable(buffer) !== -1) fail();
      if (state.active && process.hrtime.bigint()-state.active.start >= maxAge) fail();
    } catch { revoke(); }
  }
  async function exchange(request) {
    if (state.busy) revoke();
    check();
    state.busy = true;
    try {
      const bytes = frame(request);
      if (bytes.length > 4096 || writeSync(6,bytes) !== bytes.length) fail();
      const deadline = performance.now()+15000;
      while (performance.now() < deadline) {
        check();
        const size = readAvailable(buffer);
        if (size >= 0) {
          if (!size || size > 4096) fail();
          const response = Buffer.from(buffer.subarray(0,size));
          state.busy = false;
          check();
          return response;
        }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      fail();
    } catch { revoke(); }
  }
  const requestId = challenge();
  const raw = await exchange({protocol:write ? writeProtocol : requestProtocol,op:'mode',phase:'runtime',requestId});
  const report = accept(launcher,requestId,raw);
  const session = Object.freeze({report,check});
  function validate(value,requireLive) {
    try {
      if (state.busy) fail();
      if (requireLive) {
        if (!live || digest(captureOwnerRevisionLiveSelection(value)) !== launcher.selectionSha256) fail();
      } else if (digest(captureOwnerRevisionSelection(value)) !== archiveSha256) fail();
      check();
    } catch { revoke(); }
  }
  if (write) writers.set(session,Object.assign(state,{validate,exchange,revoke,check}));
  // Read-only audits on a normal V3 connection are confined to idle periods.
  // A recovery selection never starts the normal request loop.
  if (launcher.mode !== 'recovery') sessions.set(session,(value,requireLive) => {
    if (state.active) revoke();
    validate(value,requireLive);
  });
  return session;
}

function operation(value,mode) {
  const data = exact(value,['operationId','operationKind','operationUuid','requestDigest','action']);
  if (!matches(data.operationUuid,uuid) || !matches(data.operationId,hash) || !matches(data.requestDigest,hash)) fail();
  const {operationKind:kind,action} = data;
  if (mode === 'normal') {
    if (!(kind === 'campaign-revision' && ['review','approve'].includes(action) ||
          kind === 'auth-session' && ['auth.login','auth.login.v5','auth.logout'].includes(action))) fail();
  } else if (action !== 'reconcile' || !['reconcile-committed','reconcile-uncommitted'].includes(kind)) fail();
  return data;
}

function echo(state,request) {
  const {identity,selectionSha256,launcherSha256,mode,recoveryRequestSha256} = state.launcher;
  return {...request,identity,selectionSha256,launcherSha256,mode,recoveryRequestSha256,pairVerified:true,...denied};
}

// Only fingerprints cross FD6. The domain must still prove the session,
// recompute the operation from its canonical request and verify the journal.
export async function beginOwnerRevisionScope(session,selection,input) {
  const state = writers.get(session);
  if (!state) fail();
  try {
    if (state.active || state.spent) fail();
    state.validate(selection,true);
    const intent = operation(input,state.launcher.mode);
    if (state.launcher.mode === 'recovery') {
      const {operationId,operationUuid,operationKind,requestDigest} = intent;
      const recovery = digest({protocol:'POSTA_OWNER_REVISION_RECOVERY_V1',
        selectionSha256:state.launcher.selectionSha256,operationId,operationUuid,operationKind,requestDigest});
      if (recovery !== state.launcher.recoveryRequestSha256) fail();
    }
    const request = {protocol:writeProtocol,op:'begin',requestId:challenge(),...intent};
    const start = process.hrtime.bigint();
    const bytes = await state.exchange(request);
    const end = process.hrtime.bigint();
    const reply = parseStrictJson(bytes,{maxBytes:4096,maxDepth:4});
    const clock = state.launcher.mode === 'normal' ?
      captureTrustedClock(reply.clock,state.launcher.identity.bootId) : null;
    // Both peers share the same Linux boot and CLOCK_MONOTONIC domain.
    // An internally consistent but stale clock cannot start a fresh lease.
    if (clock && (BigInt(clock.monotonicNs) < start || BigInt(clock.monotonicNs) > end)) fail();
    if (end < start || end-start >= maxAge || !matches(reply.scopeId,hash) ||
        !frame({...echo(state,request),grant:true,clock,scopeId:reply.scopeId}).equals(bytes)) fail();
    state.check();
    const scope = Object.freeze({});
    const record = {state,session,scopeId:reply.scopeId,clock,start,end,intent};
    state.active = record;
    grants.set(scope,record);
    return scope;
  } catch { state.revoke(); }
}

export function assertOwnerRevisionScope(session,scope,selection,input) {
  const state = writers.get(session);
  if (!state) fail();
  try {
    const grant = grants.get(scope);
    if (!grant || state.active !== grant || grant.state !== state) fail();
    state.validate(selection,true);
    const intent = operation(input,state.launcher.mode);
    if (Object.keys(intent).some(key => intent[key] !== grant.intent[key])) fail();
    const {clock,start,end} = grant;
    const now = process.hrtime.bigint();
    if (now < end || now-start >= maxAge) fail();
    return clock === null ? null : Object.freeze({
      lower:BigInt(clock.lowerNs)+now-end,
      upper:BigInt(clock.upperNs)+now-start,
    });
  } catch { state.revoke(); }
}

export async function endOwnerRevisionScope(session,scope,selection,input,expiresAt) {
  assertOwnerRevisionScope(session,scope,selection,input);
  const state = writers.get(session);
  try {
    const {scopeId,intent} = state.active;
    const request = {protocol:writeProtocol,op:'end',requestId:challenge(),operationId:intent.operationId,scopeId};
    const bytes = await state.exchange(request);
    if (!frame({...echo(state,request),ended:true}).equals(bytes)) fail();
    state.check();
    // A cookie valid before the FD6 exchange can expire while the supervisor
    // replies. Sample the authenticated upper bound before deleting the grant.
    if (expiresAt !== undefined) {
      const bounds = assertOwnerRevisionScope(session,scope,selection,input);
      if (!bounds || !Number.isSafeInteger(expiresAt) || BigInt(expiresAt)*1000000n <= bounds.upper) fail();
    }
    grants.delete(scope);
    state.active = null;
    state.spent = state.launcher.mode === 'recovery';
  } catch { state.revoke(); }
}

// Abort only this process's pinned V3 socket. Never acknowledge an uncertain
// operation or close a recycled descriptor. A new generation must reconcile.
export function abortOwnerRevisionWrite(session) {
  const state = writers.get(session);
  if (!state) return;
  writers.delete(session);
  sessions.delete(session);
  state.revoked = true;
  state.active = null;
  try {
    const fd = fstatSync(6,{bigint:true});
    if (fd.isSocket() && fd.ino === BigInt(state.launcher.identity.scopeInode)) closeSync(6);
  } catch { /* already gone */ }
}

// Only the low-level journal readers understand a recovery grant. Never
// register a recovery session as an ordinary closed reader or HTTP peer.
export function assertOwnerRevisionJournalSelection(capability,selection) {
  const grant = grants.get(capability);
  if (!grant) return assertClosedOwnerRevisionLiveSelection(capability,selection);
  if (!['reconcile-committed','reconcile-uncommitted'].includes(grant.intent.operationKind) ||
      assertOwnerRevisionScope(grant.session,capability,selection,grant.intent) !== null) fail();
}
