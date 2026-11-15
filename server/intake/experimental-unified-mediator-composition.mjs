// Laboratory composition for the single API Gateway/Lambda mediator boundary.
// It requires the main and DLQ bindings to identify the same installation,
// generation, client certificate, API and physical DynamoDB table before
// either authority is exposed. It still refuses production/Lambda through the
// underlying candidates and grants no admission, ACK or sending capability.
import { timingSafeEqual } from 'node:crypto';
import { capturePlainData } from '../plain-data.mjs';
import { createExperimentalMainMediatorAuthority, createOperationalMainMediatorAuthority } from './mediator-composition-candidate.mjs';
import { createExperimentalDlqMediatorAuthority, createOperationalDlqMediatorAuthority } from './dlq-mediator-composition.mjs';
import { createExperimentalMediatorHandler, createOperationalMediatorHandler } from './mediator-http-candidate.mjs';

const optionFields = ['client', 'main', 'dlq', 'timeoutMs', 'assertDispatchAllowed'];
const mainFields = ['identity', 'envelope', 'publicKey', 'expectedRootVersion',
  'expectedAnchorDigest', 'binding', 'bindingSignature', 'expectedBindingDigest'];
const dlqFields = ['envelope', 'publicKey', 'expectedRootVersion',
  'expectedAnchorDigest', 'binding', 'bindingSignature', 'expectedBindingDigest'];
const commonBindingFields = ['installationId', 'generationId', 'epochId', 'apiId',
  'certificateSha256', 'rootVersion'];
const tableFields = ['account', 'region', 'tableName', 'tableId'];

function exactObject(value, fields) {
  const captured = capturePlainData(value, fields);
  if (Object.keys(captured).length !== fields.length ||
      fields.some(field => !Object.hasOwn(captured, field))) {
    throw new Error('unified mediator unavailable');
  }
  return captured;
}

function physicalTable(value) {
  return exactObject(value, tableFields);
}

function samePublicKey(left, right) {
  try {
    const a = left.export({ type: 'spki', format: 'der' });
    const b = right.export({ type: 'spki', format: 'der' });
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

export function createExperimentalUnifiedMediatorComposition(options) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('unified mediator unavailable');
  return createUnifiedMediatorComposition(options, {
    createMainAuthority: createExperimentalMainMediatorAuthority,
    createDlqAuthority: createExperimentalDlqMediatorAuthority,
    createHandler: createExperimentalMediatorHandler,
  });
}

export function createOperationalUnifiedMediatorComposition(options) {
  if (process.env.NODE_ENV !== 'production' || !process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('unified mediator unavailable');
  return createUnifiedMediatorComposition(options, {
    createMainAuthority: createOperationalMainMediatorAuthority,
    createDlqAuthority: createOperationalDlqMediatorAuthority,
    createHandler: createOperationalMediatorHandler,
  });
}

function createUnifiedMediatorComposition(options, factories) {
  const input = exactObject(options, optionFields);
  const main = exactObject(input.main, mainFields);
  const dlq = exactObject(input.dlq, dlqFields);
  const mainIdentity = exactObject(main.identity,
    ['table', 'installationId', 'storeId', 'generationId', 'epochId']);
  const mainBinding = exactObject(main.binding,
    ['installationId', 'storeId', 'generationId', 'epochId', 'apiId',
      'certificateSha256', 'anchorDigest', 'rootVersion']);
  const dlqBinding = exactObject(dlq.binding,
    ['installationId', 'generationId', 'epochId', 'sessionId', 'apiId',
      'certificateSha256', 'anchorDigest', 'rootVersion']);
  const mainPayload = exactObject(main.envelope?.payload,
    ['format', 'installationId', 'storeId', 'rootVersion', 'table']);
  const dlqPayload = exactObject(dlq.envelope?.payload,
    ['format', 'installationId', 'storeId', 'rootVersion', 'table']);
  const mainTable = physicalTable(mainPayload.table);
  const dlqTable = physicalTable(dlqPayload.table);
  if (mainIdentity.storeId !== 'main' || mainBinding.storeId !== 'main' ||
      mainPayload.storeId !== 'main' || dlqPayload.storeId !== 'dlq' ||
      mainIdentity.table !== mainTable.tableName ||
      commonBindingFields.some(field => mainBinding[field] !== dlqBinding[field]) ||
      mainPayload.installationId !== dlqPayload.installationId ||
      mainPayload.installationId !== mainBinding.installationId ||
      mainPayload.rootVersion !== dlqPayload.rootVersion ||
      tableFields.some(field => mainTable[field] !== dlqTable[field]) ||
      !samePublicKey(main.publicKey, dlq.publicKey)) {
    throw new Error('unified mediator unavailable');
  }

  let mainAuthority;
  let dlqAuthority;
  try {
    mainAuthority = factories.createMainAuthority({
      client: input.client,
      ...main,
      timeoutMs: input.timeoutMs,
      assertDispatchAllowed: input.assertDispatchAllowed,
    }).authority;
    dlqAuthority = factories.createDlqAuthority({
      client: input.client,
      ...dlq,
      timeoutMs: input.timeoutMs,
      assertDispatchAllowed: input.assertDispatchAllowed,
    }).authority;
    const handler = factories.createHandler({
      authority: mainAuthority,
      dlqAuthority,
      certificateSha256: mainBinding.certificateSha256,
      apiId: mainBinding.apiId,
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      try { mainAuthority.close(); } finally { dlqAuthority.close(); }
    };
    const status = () => {
      const mainStatus = mainAuthority.status();
      const dlqStatus = dlqAuthority.status();
      return Object.freeze({
        closed: mainStatus.closed && dlqStatus.closed,
        uncertain: mainStatus.uncertain || dlqStatus.uncertain,
        busy: mainStatus.busy || dlqStatus.busy,
        pending: (mainStatus.pending ?? 0) + (dlqStatus.pending ?? 0),
        main: mainStatus,
        dlq: dlqStatus,
        clean: false,
        admission: false,
        ack: false,
      });
    };
    const closeAndWait = async () => {
      close();
      const results = await Promise.allSettled([
        mainAuthority.closeAndWait(),
        dlqAuthority.closeAndWait(),
      ]);
      const snapshot = status();
      return Object.freeze({
        closed: true,
        uncertain: snapshot.uncertain || results.some(result => result.status === 'rejected'),
        clean: false,
        admission: false,
        ack: false,
      });
    };
    return Object.freeze({ handler, close, closeAndWait, status });
  } catch (error) {
    try { mainAuthority?.close(); } finally { dlqAuthority?.close(); }
    throw error;
  }
}
