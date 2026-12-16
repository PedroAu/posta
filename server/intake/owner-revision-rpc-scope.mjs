// A process-local grant, never a wire field or a credential for another host.
// Every layer still has to authenticate its own peer and authority.
import {campaignRevisionAuthorityId} from '../campaign-revision-authority.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {assertOwnerRevisionScope} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';

const permits = new WeakMap();
const issued = new WeakSet();
const identityFields = ['installationId','storeId','generationId','epochId'];
const requestFields = ['operationType','operationId','expectedVersion','previousPosition','previousCommitment'];
const terminalFields = [...requestFields,'position','nextCommitment'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const fail = () => { throw new Error('Owner revision RPC unavailable.'); };
function counter(value,step) {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value) ||
      BigInt(value)+step >= (1n<<64n)) fail();
  return String(BigInt(value)+step);
}

export function createOwnerRevisionRpcPermit(session,scope,input,operation,head,readCommitted) {
  return issuePermit(session,scope,input,operation,head,readCommitted,null);
}

// Recovery can only observe or finish a previously committed revision. It
// cannot mint a local entry, reserve a new operation or change the successor.
export function createOwnerRevisionRecoveryPermit(session,scope,input,operation,head,successor,terminal=false) {
  const next = capturePlainData(successor,['position','version','commitment']);
  if (typeof terminal !== 'boolean' || !digest(next.commitment)) fail();
  return issuePermit(session,scope,input,operation,head,() => next.commitment,{next,terminal});
}

function issuePermit(session,scope,input,operation,head,readCommitted,recovery) {
  const selection = captureOwnerRevisionLiveSelection(input);
  const {archive} = selection;
  const intent = capturePlainData(operation,['operationId','operationUuid','operationKind','requestDigest','action']);
  const predecessor = capturePlainData(head,['version','position','commitment']);
  if ((readCommitted !== undefined && typeof readCommitted !== 'function') || issued.has(scope) ||
      (recovery ? intent.operationKind !== 'reconcile-committed' || intent.action !== 'reconcile'
        : intent.operationKind !== 'campaign-revision' || !['review','approve'].includes(intent.action)) ||
      !digest(predecessor.commitment) ||
      typeof intent.operationUuid !== 'string' ||
      intent.operationId !== campaignRevisionAuthorityId(archive.installationId,archive.storeId,archive.tenantId,
        archive.actor,archive.campaign,intent.operationUuid) ||
      (assertOwnerRevisionScope(session,scope,selection,intent) === null) !== !!recovery) fail();
  const position = counter(predecessor.position,1n);
  const version = counter(predecessor.version,2n);
  if (recovery && (recovery.next.version !== version || recovery.next.position !== position ||
      recovery.next.commitment === predecessor.commitment)) fail();
  const base = Object.freeze({operationType:'campaign-revision',operationId:intent.operationId,
    expectedVersion:predecessor.version,previousPosition:predecessor.position,previousCommitment:predecessor.commitment});
  const permit = Object.freeze(Object.create(null));
  issued.add(scope);
  permits.set(permit,{session,scope,selection,intent,base,position,version,readCommitted,recovery});
  return permit;
}

export function assertOwnerRevisionRpcPermit(permit,identity,payload) {
  const record = permits.get(permit);
  if (!record) fail();
  const {session,scope,selection,intent,base,position,recovery} = record;
  const target = capturePlainData(identity);
  if (identityFields.some(field => target[field] !== selection.archive[field]) ||
      (assertOwnerRevisionScope(session,scope,selection,intent) === null) !== !!recovery) fail();
  if (payload === undefined) return true;
  const value = capturePlainData(payload,terminalFields);
  if (requestFields.some(field => value[field] !== base[field])) fail();
  // Only the trusted local writer sees the closed-over readback, set once
  // after COMMIT. It is not evidence for a remote verifier. The supervisor
  // independently audits MAIN and the sealed ledger before releasing confirm.
  if (Object.keys(value).length !== requestFields.length) {
    if (value.position !== position || !digest(value.nextCommitment) ||
        value.nextCommitment === base.previousCommitment || !record.readCommitted ||
        record.readCommitted() !== value.nextCommitment) fail();
    if (record.pinned && record.pinned !== value.nextCommitment) fail();
    record.pinned = value.nextCommitment;
  }
  return true;
}

export function isOwnerRevisionRecoveryPermit(permit) {
  return !!permits.get(permit)?.recovery;
}

export function ownerRevisionRecoveryBase(permit,identity) {
  if (!isOwnerRevisionRecoveryPermit(permit)) fail();
  assertOwnerRevisionRpcPermit(permit,identity);
  return permits.get(permit).base;
}

export function assertOwnerRevisionRecoveryMethod(permit,identity,method,payload) {
  if (!isOwnerRevisionRecoveryPermit(permit)) fail();
  return assertOwnerRevisionRpcMethod(permit,identity,method,payload);
}

export function assertOwnerRevisionRpcMethod(permit,identity,method,payload) {
  const record = permits.get(permit);
  if (!record || payload === undefined) fail();
  const {recovery} = record;
  if (method === 'discoverPrepared') {
    if (!recovery || recovery.terminal || Object.keys(capturePlainData(payload,[])).length) fail();
    return assertOwnerRevisionRpcPermit(permit,identity);
  }
  assertOwnerRevisionRpcPermit(permit,identity,payload);
  const successor = Object.hasOwn(capturePlainData(payload,terminalFields),'position');
  if (recovery?.terminal) {
    if (method !== 'observe' || !successor) fail();
  } else if (method !== 'observe' && !(method === 'reserve' && !recovery && !successor) &&
      !(method === 'confirm' && successor) &&
      !(method === 'observeFinalizationPrepared' && recovery && successor)) fail();
  return true;
}

// The ordinary commitment issuer never acquires this operation type.
export function assertOwnerRevisionJournalEntry(permit,identity,entry) {
  const record = permits.get(permit);
  if (!record || record.recovery || entry.position !== record.position || entry.version !== record.version) fail();
  assertOwnerRevisionRpcPermit(permit,identity,{
    operationId:entry.operationId, operationType:entry.operationType,
    previousCommitment:entry.previousCommitment,previousPosition:record.base.previousPosition,
    expectedVersion:record.base.expectedVersion,
  });
  return record.selection;
}
