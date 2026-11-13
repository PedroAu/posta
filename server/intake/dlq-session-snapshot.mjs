// Point-in-time observation only. Absence is not a fence against an earlier
// request still in flight and does not grant a new session or queue admission.
import { TransactGetItemsCommand } from '@aws-sdk/client-dynamodb';

const id = /^[A-Za-z0-9._-]{1,128}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const fields = item => Object.keys(item).sort().join(',');
const scalar = (value, type) => value && typeof value === 'object' && Object.keys(value).length === 1 && typeof value[type] === 'string' ? value[type] : undefined;

// Cross-field invariants already enforced when reading DynamoDB must also hold
// at the HTTP boundary and in the client interpreting that boundary.
export function isConsistentDlqSnapshotSummary(head, reservation, hasOperation) {
  if (typeof hasOperation !== 'boolean') return false;
  if (head === 'ABSENT') return reservation === 'ABSENT' && !hasOperation;
  if (head === 'READY') return reservation === 'ABSENT';
  if (head === 'PREPARED') return reservation === 'OCCUPIED' && hasOperation;
  if (head === 'COMPLETED') return reservation === 'ABSENT' && hasOperation;
  return false;
}

export function buildDlqSessionSnapshot({ table, installationId }) {
  if (typeof table !== 'string' || !/^[A-Za-z0-9_.-]{3,255}$/.test(table) || typeof installationId !== 'string' || !id.test(installationId)) throw new Error('DLQ snapshot unavailable');
  return new TransactGetItemsCommand({ TransactItems: ['SESSION_OWNER', 'LATEST_OPERATION', 'READ_RESERVATION'].map(sk => ({ Get: { TableName: table, Key: { pk: { S: `DLQ#${installationId}` }, sk: { S: sk } } } })) });
}

export function parseDlqSessionSnapshot({ response, installationId, sessionId }) {
  if (typeof installationId !== 'string' || !id.test(installationId) || typeof sessionId !== 'string' || !uuid.test(sessionId) || response?.$metadata?.httpStatusCode !== 200 || !Array.isArray(response.Responses) || response.Responses.length !== 3) throw new Error('DLQ snapshot unavailable');
  const [owner, head, reservation] = response.Responses.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || Object.keys(entry).some(key => key !== 'Item')) throw new Error('DLQ snapshot unavailable');
    return entry.Item;
  });
  const common = (item, sk, protocol) => item && scalar(item.pk, 'S') === `DLQ#${installationId}` && scalar(item.sk, 'S') === sk && scalar(item.installation_id, 'S') === installationId && scalar(item.protocol, 'N') === protocol;
  let ownerState = 'ABSENT';
  if (owner !== undefined) {
    const actual = scalar(owner.session_id, 'S');
    if (!common(owner, 'SESSION_OWNER', '1') || fields(owner) !== 'installation_id,pk,protocol,session_id,sk' || !actual || !uuid.test(actual)) throw new Error('DLQ snapshot unavailable');
    ownerState = actual === sessionId ? 'MATCHING' : 'OTHER';
  }
  let headState = 'ABSENT', reservationId, kind;
  if (head !== undefined) {
    headState = scalar(head.state, 'S');
    if (!common(head, 'LATEST_OPERATION', '4') || !['READY', 'PREPARED', 'COMPLETED'].includes(headState)) throw new Error('DLQ snapshot unavailable');
    if (fields(head) !== 'installation_id,pk,protocol,sk,state') {
      reservationId = scalar(head.reservation_id, 'S'); kind = scalar(head.operation_kind, 'S');
      if (fields(head) !== 'installation_id,operation_kind,pk,protocol,reservation_id,sk,state' || !reservationId || !uuid.test(reservationId) || !['read', 'recovery', 'send'].includes(kind)) throw new Error('DLQ snapshot unavailable');
    } else if (headState !== 'READY') throw new Error('DLQ snapshot unavailable');
  }
  let occupied = false;
  if (reservation !== undefined) {
    const reservationValue = scalar(reservation.reservation_id, 'S');
    const reservationKind = scalar(reservation.operation_kind, 'S');
    if (!common(reservation, 'READ_RESERVATION', '4') || fields(reservation) !== 'installation_id,operation_kind,pk,protocol,reservation_id,sk' || !reservationValue || !uuid.test(reservationValue) || !['read', 'recovery', 'send'].includes(reservationKind) || headState !== 'PREPARED' || reservationValue !== reservationId || reservationKind !== kind) throw new Error('DLQ snapshot unavailable');
    occupied = true;
  }
  if (headState === 'PREPARED' && !occupied) throw new Error('DLQ snapshot unavailable');
  return Object.freeze({ owner: ownerState, head: headState, reservation: occupied ? 'OCCUPIED' : 'ABSENT', ...(reservationId ? { reservationId, kind } : {}), clean: false, admission: false, ack: false });
}
