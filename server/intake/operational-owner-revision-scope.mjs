// Separate mode-only FD6 client. Never register this as an operation scope.
// A matched transcript does not authenticate the MAIN origin or grant access.
import {createHash, randomBytes} from 'node:crypto';
import {fstatSync, readSync, writeSync} from 'node:fs';
import {capturePlainData} from '../plain-data.mjs';
import {captureOwnerRevisionSelection,captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';

const archiveProtocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1';
const liveProtocol = 'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V2';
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

function pin(input,live) {
  const data = exact(input,['identity','selection','launcherRequestId','launcherSha256']);
  const identity = inventory(data.identity);
  const protocol = live ? liveProtocol : archiveProtocol;
  const selection = live ? captureOwnerRevisionLiveSelection(data.selection) : captureOwnerRevisionSelection(data.selection);
  const selectionSha256 = digest(selection);
  const {launcherRequestId,launcherSha256} = data;
  const launcher = {
    protocol,op:'mode',phase:'launcher',requestId:launcherRequestId,mode:'closed',profile:'owner-test-v1',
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
  return Object.freeze({mode:'closed',...denied,selectionSha256:launcher.selectionSha256});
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

async function negotiate(input,live) {
  if (process.platform !== 'linux' || attempted) fail();
  attempted = true;
  const {launcher,archiveSha256} = pin(input,live);
  const buffer = Buffer.alloc(4097);
  let revoked = false;
  function check() {
    if (revoked) fail();
    try {
      inspect(launcher.identity);
      if (readAvailable(buffer) !== -1) fail();
    } catch {
      revoked = true;
      fail();
    }
  }
  check();
  const requestId = randomBytes(16).toString('hex');
  const request = frame({protocol:requestProtocol,op:'mode',phase:'runtime',requestId});
  if (writeSync(6,request) !== request.length) fail();
  const deadline = performance.now()+15000;
  while (performance.now() < deadline) {
    const size = readAvailable(buffer);
    if (size >= 0) {
      const report = accept(launcher,requestId,buffer.subarray(0,size));
      check();
      const session = Object.freeze({report,check});
      sessions.set(session, (selection,requireLive) => {
        try {
          // A live selection can revalidate its own archive, never the reverse.
          if (requireLive) {
            if (!live || digest(captureOwnerRevisionLiveSelection(selection)) !== launcher.selectionSha256) fail();
          } else if (digest(captureOwnerRevisionSelection(selection)) !== archiveSha256) fail();
          check();
        } catch {
          revoked = true;
          fail();
        }
      });
      return session;
    }
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  fail();
}
