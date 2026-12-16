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
  const selection = captureOwnerRevisionLiveSelection(input);
  const {archive} = selection;
  const intent = capturePlainData(operation,['operationId','operationUuid','operationKind','requestDigest','action']);
  const predecessor = capturePlainData(head,['version','position','commitment']);
  if ((readCommitted !== undefined && typeof readCommitted !== 'function') || issued.has(scope) || intent.operationKind !== 'campaign-revision' ||
      !['review','approve'].includes(intent.action) || !digest(predecessor.commitment) ||
      typeof intent.operationUuid !== 'string' ||
      intent.operationId !== campaignRevisionAuthorityId(archive.installationId,archive.storeId,archive.tenantId,
        archive.actor,archive.campaign,intent.operationUuid) ||
      !assertOwnerRevisionScope(session,scope,selection,intent)) fail();
  const position = counter(predecessor.position,1n);
  const version = counter(predecessor.version,2n);
  const base = Object.freeze({operationType:intent.operationKind,operationId:intent.operationId,
    expectedVersion:predecessor.version,previousPosition:predecessor.position,previousCommitment:predecessor.commitment});
  const permit = Object.freeze(Object.create(null));
  issued.add(scope);
  permits.set(permit,{session,scope,selection,intent,base,position,version,readCommitted});
  return permit;
}

export function assertOwnerRevisionRpcPermit(permit,identity,payload) {
  const record = permits.get(permit);
  if (!record) fail();
  const {session,scope,selection,intent,base,position} = record;
  const target = capturePlainData(identity);
  if (identityFields.some(field => target[field] !== selection.archive[field]) ||
      !assertOwnerRevisionScope(session,scope,selection,intent)) fail();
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

// The ordinary commitment issuer never acquires this operation type.
export function assertOwnerRevisionJournalEntry(permit,identity,entry) {
  const record = permits.get(permit);
  if (!record || entry.position !== record.position || entry.version !== record.version) fail();
  assertOwnerRevisionRpcPermit(permit,identity,{
    operationId:entry.operationId, operationType:entry.operationType,
    previousCommitment:entry.previousCommitment,previousPosition:record.base.previousPosition,
    expectedVersion:record.base.expectedVersion,
  });
  return record.selection;
}
