// Fixed domain transitions for the experimental DLQ reservation. Callers must
// bind installation and table to authenticated configuration, not request data.
// Building a transaction does not establish ownership or authorize a send.
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
function context({ table, installationId, reservationId, kind }) {
  if (typeof table !== 'string' || !/^[A-Za-z0-9_.-]{3,255}$/.test(table) || typeof installationId !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(installationId) || typeof reservationId !== 'string' || !uuid.test(reservationId) || !['read', 'recovery', 'send'].includes(kind)) throw new Error('invalid DLQ reservation transition');
  const pk = { S: `DLQ#${installationId}` };
  const key = sk => ({ pk, sk: { S: sk } });
  const identity = { installation_id: { S: installationId }, reservation_id: { S: reservationId }, operation_kind: { S: kind }, protocol: { N: '4' } };
  const condition = 'installation_id = :installation AND reservation_id = :reservation AND operation_kind = :kind AND protocol = :protocol';
  const values = { ':installation': { S: installationId }, ':reservation': { S: reservationId }, ':kind': { S: kind }, ':protocol': { N: '4' } };
  return { table, installationId, key, identity, condition, values };
}

export function buildDlqReservationBegin(input) {
  const c = context(input);
  return { TransactItems: [
    { Put: { TableName: c.table, Item: { ...c.key('READ_RESERVATION'), ...c.identity }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } },
    { Put: { TableName: c.table, Item: { ...c.key(`OP#${input.reservationId}`), ...c.identity, state: { S: 'PREPARED' } }, ConditionExpression: 'attribute_not_exists(pk) AND attribute_not_exists(sk)' } },
    { Put: { TableName: c.table, Item: { ...c.key('LATEST_OPERATION'), ...c.identity, state: { S: 'PREPARED' } }, ConditionExpression: 'installation_id = :installation AND protocol = :protocol AND #state = :ready', ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ':installation': { S: c.installationId }, ':protocol': { N: '4' }, ':ready': { S: 'READY' } } } },
  ] };
}

export function buildDlqReservationComplete(input) {
  const c = context(input);
  const update = sk => ({ Update: { TableName: c.table, Key: c.key(sk), UpdateExpression: 'SET #state = :completed', ConditionExpression: `${c.condition} AND #state = :prepared`, ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ...c.values, ':prepared': { S: 'PREPARED' }, ':completed': { S: 'COMPLETED' } } } });
  return { TransactItems: [
    { Delete: { TableName: c.table, Key: c.key('READ_RESERVATION'), ConditionExpression: c.condition, ExpressionAttributeValues: c.values } },
    update(`OP#${input.reservationId}`), update('LATEST_OPERATION'),
  ] };
}

export function buildDlqReservationAcknowledge(input) {
  const c = context(input);
  const update = (sk, state, value) => ({ Update: { TableName: c.table, Key: c.key(sk), UpdateExpression: `SET #state = :${state}`, ConditionExpression: `${c.condition} AND #state = :completed`, ExpressionAttributeNames: { '#state': 'state' }, ExpressionAttributeValues: { ...c.values, ':completed': { S: 'COMPLETED' }, [`:${state}`]: { S: value } } } });
  return { TransactItems: [update(`OP#${input.reservationId}`, 'acknowledged', 'ACKNOWLEDGED'), update('LATEST_OPERATION', 'ready', 'READY')] };
}
