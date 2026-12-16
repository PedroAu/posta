import { capturePlainData } from '../plain-data.mjs';
import {
  assertOwnerRevisionRpcPermit, assertOwnerRevisionRecoveryMethod,
  isOwnerRevisionRecoveryPermit, ownerRevisionRecoveryBase,
} from './owner-revision-rpc-scope.mjs';
import {campaignRevisionFixtureKind, campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';
// Request construction for the candidate authority in ADR-018. This module is
// deliberately not an AWS client, an attestor, a lock, or a source of truth.
// It does not make the Posta intake operational and never grants ACK/clean.
// A separately authenticated mediator must own all writes, bind the actual
// table identity to an independently protected anchor, and enforce host fence.

const MAX_VERSION = (1n << 64n) - 1n;
const ID = /^[A-Za-z0-9._-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const TYPES = new Set(["schema", "open", "nonce", "binding", "intent", "conflict", "quarantine", "replay-main", "replay-spool", "checkpoint", "provider-completion", "consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume", "owner-test-prepare", "owner-test-finish"]);

function id(value) {
  if (typeof value !== "string" || !ID.test(value)) throw new Error("invalid authority request");
  return value;
}
function hash(value) {
  if (typeof value !== "string" || !HASH.test(value)) throw new Error("invalid authority request");
  return value;
}
function unsigned(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value)) throw new Error("invalid authority request");
  const n = BigInt(value);
  if (n > MAX_VERSION) throw new Error("invalid authority request");
  return n;
}
const s = (value) => ({ S: value });
const n = (value) => ({ N: value.toString() });

function input(value, ownerRevision) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid authority request");
  const { table, installationId, storeId, generationId, epochId, operationId, operationType, expectedVersion, previousCommitment, previousPosition } = value;
  id(table); id(installationId); id(storeId); id(generationId); id(epochId); id(operationId);
  if (table.length < 3) throw new Error("invalid authority request");
  if (ownerRevision) {
    if (operationType !== campaignRevisionFixtureKind) throw new Error("invalid authority request");
  } else if (!TYPES.has(operationType) && !(campaignRevisionFixtureEnabled() && operationType === campaignRevisionFixtureKind)) throw new Error("invalid authority request");
  hash(previousCommitment);
  const v = unsigned(expectedVersion);
  return { table, installationId, storeId, generationId, epochId, operationId, operationType, expectedVersion: v, previousCommitment, previousPosition: unsigned(previousPosition) };
}

// State and operations are scoped by installation AND store. IDs cannot
// contain '#', so the framed key is unambiguous. Generation is intentionally
// not part of the key: changing it must contend with the previous generation.
function keys(i) {
  const partition = s(`INSTALL#${i.installationId}#STORE#${i.storeId}`);
  return {
    state: { pk: partition, sk: s("STATE") },
    operation: { pk: partition, sk: s(`OP#${i.operationId}`) },
  };
}

function commonValues(i) {
  return { ":protocol": n(1), ":installation": s(i.installationId), ":store": s(i.storeId), ":generation": s(i.generationId), ":epoch": s(i.epochId), ":version": n(i.expectedVersion), ":previous": s(i.previousCommitment), ":priorPosition": n(i.previousPosition) };
}
const identityCondition = "protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND version = :version AND commitment = :previous AND #position = :priorPosition";

/** Builds an atomic state+ledger reservation. No automatic initial provision. */
export function buildFreshnessReservation(value) {
  return reservation(value, false);
}

function reservation(value, ownerRevision) {
  const i = input(value, ownerRevision);
  // Reservation consumes one version and its eventual confirmation another.
  // The local position must also be capable of advancing before we mutate.
  if (i.expectedVersion > MAX_VERSION - 2n || i.previousPosition === MAX_VERSION) throw new Error("authority version exhausted");
  const key = keys(i);
  const values = { ...commonValues(i), ":confirmed": s("CONFIRMED"), ":prepared": s("PREPARED"), ":operation": s(i.operationId), ":next": n(i.expectedVersion + 1n) };
  return { TransactItems: [
    { Update: { TableName: i.table, Key: key.state, UpdateExpression: "SET #state = :prepared, operation_id = :operation, version = :next", ConditionExpression: `${identityCondition} AND #state = :confirmed`, ExpressionAttributeNames: { "#state": "state", "#position": "position" }, ExpressionAttributeValues: values } },
    { Put: { TableName: i.table, Item: { ...key.operation, protocol: n(1), installation_id: s(i.installationId), store_id: s(i.storeId), generation_id: s(i.generationId), epoch_id: s(i.epochId), operation_id: s(i.operationId), operation_type: s(i.operationType), expected_version: n(i.expectedVersion), previous_commitment: s(i.previousCommitment), previous_position: n(i.previousPosition), state: s("PREPARED") }, ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" } },
  ] };
}

// A recovery barrier wins the same compare-and-set as any delayed reservation.
// Its identity lives in the authority until the ordinary cancellation journal
// records and finalizes it. It does not prove that a host was fenced.
export function buildFreshnessRecoveryBarrier(value) {
  if (value?.operationType !== "checkpoint") throw new Error("invalid authority request");
  const transaction = buildFreshnessReservation(value);
  transaction.TransactItems[0].Update.ExpressionAttributeValues[":prepared"] = s("CANCELLING");
  transaction.TransactItems[1].Put.Item.state = s("CANCELLING");
  return transaction;
}

/** Confirms only the exact prepared operation, position and commitment. */
export function buildFreshnessConfirmation(value) {
  return confirmation(value, false);
}

function confirmation(value, ownerRevision) {
  const i = input(value, ownerRevision);
  const nextCommitment = hash(value.nextCommitment);
  // The prepared state must be exactly one version after the reservation.
  if (i.expectedVersion > MAX_VERSION - 2n) throw new Error("authority version exhausted");
  const position = unsigned(value.position);
  if (position !== i.previousPosition + 1n) throw new Error("invalid authority request");
  const key = keys(i);
  const stateValues = { ...commonValues(i), ":version": n(i.expectedVersion + 1n), ":prepared": s("PREPARED"), ":confirmed": s("CONFIRMED"), ":operation": s(i.operationId), ":next": n(i.expectedVersion + 2n), ":commitment": s(nextCommitment), ":position": n(value.position) };
  const ledgerValues = { ...commonValues(i), ":prepared": s("PREPARED"), ":confirmed": s("CONFIRMED"), ":operation": s(i.operationId), ":type": s(i.operationType), ":commitment": s(nextCommitment), ":position": n(value.position) };
  return { TransactItems: [
    { Update: { TableName: i.table, Key: key.state, UpdateExpression: "SET #state = :confirmed, version = :next, commitment = :commitment, #position = :position REMOVE operation_id", ConditionExpression: `${identityCondition} AND #state = :prepared AND operation_id = :operation`, ExpressionAttributeNames: { "#state": "state", "#position": "position" }, ExpressionAttributeValues: stateValues } },
    { Update: { TableName: i.table, Key: key.operation, UpdateExpression: "SET #state = :confirmed, commitment = :commitment, #position = :position", ConditionExpression: "protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND expected_version = :version AND previous_commitment = :previous AND previous_position = :priorPosition AND operation_id = :operation AND operation_type = :type AND #state = :prepared", ExpressionAttributeNames: { "#state": "state", "#position": "position" }, ExpressionAttributeValues: ledgerValues } },
  ] };
}

// A durable claim prevents confirmation and new reservations while a local
// recovery journal entry is prepared. It does not establish host fencing.
export function buildFreshnessCancellationClaim(value) {
  const i = input(value);
  if (i.expectedVersion > MAX_VERSION - 2n || i.previousPosition === MAX_VERSION) throw new Error("authority version exhausted");
  const key = keys(i);
  const stateValues = { ...commonValues(i), ":version": n(i.expectedVersion + 1n), ":prepared": s("PREPARED"), ":cancelling": s("CANCELLING"), ":operation": s(i.operationId) };
  const ledgerValues = { ...commonValues(i), ":prepared": s("PREPARED"), ":cancelling": s("CANCELLING"), ":operation": s(i.operationId), ":type": s(i.operationType) };
  return { TransactItems: [
    { Update: { TableName: i.table, Key: key.state, UpdateExpression: "SET #state = :cancelling", ConditionExpression: `${identityCondition} AND #state = :prepared AND operation_id = :operation`, ExpressionAttributeNames: { "#state": "state", "#position": "position" }, ExpressionAttributeValues: stateValues } },
    { Update: { TableName: i.table, Key: key.operation, UpdateExpression: "SET #state = :cancelling", ConditionExpression: "protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND expected_version = :version AND previous_commitment = :previous AND previous_position = :priorPosition AND operation_id = :operation AND operation_type = :type AND #state = :prepared", ExpressionAttributeNames: { "#state": "state" }, ExpressionAttributeValues: ledgerValues } },
  ] };
}

// The authenticated local tombstone advances position/version exactly like a
// normal commit. Finalization can only win after the durable claim.
export function buildFreshnessCancellationFinalization(value) {
  const i = input(value);
  if (unsigned(value.position) !== i.previousPosition + 1n) throw new Error("invalid authority request");
  const transaction = buildFreshnessConfirmation(value);
  const [state, ledger] = transaction.TransactItems.map((entry) => entry.Update);
  for (const update of [state, ledger]) update.ExpressionAttributeValues[":prepared"] = s("CANCELLING");
  ledger.ExpressionAttributeValues[":confirmed"] = s("CANCELLED");
  return transaction;
}

/** Races an absent reservation by advancing the same version and recording a
 * tombstone atomically. Failure or timeout is always ambiguous to the caller. */
export function buildFreshnessTombstone(value) {
  const i = input(value);
  // Tombstone consumes one version; it cannot advance an exhausted state.
  if (i.expectedVersion >= MAX_VERSION) throw new Error("authority version exhausted");
  const key = keys(i);
  return { TransactItems: [
    { Update: { TableName: i.table, Key: key.state, UpdateExpression: "SET version = :next", ConditionExpression: `${identityCondition} AND #state = :confirmed`, ExpressionAttributeNames: { "#state": "state", "#position": "position" }, ExpressionAttributeValues: { ...commonValues(i), ":next": n(i.expectedVersion + 1n), ":confirmed": s("CONFIRMED") } } },
    { Put: { TableName: i.table, Item: { ...key.operation, protocol: n(1), installation_id: s(i.installationId), store_id: s(i.storeId), generation_id: s(i.generationId), epoch_id: s(i.epochId), operation_id: s(i.operationId), operation_type: s(i.operationType), expected_version: n(i.expectedVersion), previous_commitment: s(i.previousCommitment), previous_position: n(i.previousPosition), state: s("REJECTED") }, ConditionExpression: "attribute_not_exists(pk) AND attribute_not_exists(sk)" } },
  ] };
}

/** Atomic *observation*, not a lock or proof that an earlier write cannot land. */
export function buildFreshnessSnapshot(value) {
  return snapshot(value, false);
}

function snapshot(value, ownerRevision) {
  const i = input(value, ownerRevision);
  const key = keys(i);
  return { TransactItems: [
    { Get: { TableName: i.table, Key: key.state } },
    { Get: { TableName: i.table, Key: key.operation } },
  ] };
}

const eq = (item, field, type, expected) => item?.[field] && Object.keys(item[field]).length === 1 && item[field][type] === expected;
const matchIdentity = (item, i) => eq(item, "pk", "S", `INSTALL#${i.installationId}#STORE#${i.storeId}`) && eq(item, "protocol", "N", "1") && eq(item, "installation_id", "S", i.installationId) && eq(item, "store_id", "S", i.storeId) && eq(item, "generation_id", "S", i.generationId) && eq(item, "epoch_id", "S", i.epochId);

export function buildFreshnessHeadObservation(i) {
  for (const name of ["table", "installationId", "storeId", "generationId", "epochId"]) id(i[name]);
  if (i.table.length < 3) throw new Error("invalid authority request");
  unsigned(i.expectedVersion); unsigned(i.previousPosition); hash(i.previousCommitment);
  const partition = s(`INSTALL#${i.installationId}#STORE#${i.storeId}`);
  return { TransactItems: [{ Get: { TableName: i.table, Key: { pk: partition, sk: s("STATE") } } }] };
}

export function matchesConfirmedFreshnessHead(i, response) {
  const state = response?.Responses?.[0]?.Item;
  return Boolean(Array.isArray(response?.Responses) && response.Responses.length === 1 && matchIdentity(state, i)
    && eq(state, "sk", "S", "STATE") && eq(state, "state", "S", "CONFIRMED") && !Object.hasOwn(state, "operation_id")
    && eq(state, "version", "N", i.expectedVersion) && eq(state, "position", "N", i.previousPosition)
    && eq(state, "commitment", "S", i.previousCommitment));
}

/** Interpret only the two-item snapshot for this exact request. The result is
 * informational and never grants admission, ACK, fencing, or a clean state.
 * A missing item is UNCERTAIN: an earlier timed-out write may still complete. */
export function inspectFreshnessSnapshot(value, response) {
  return inspectSnapshot(value, response, false);
}

function inspectSnapshot(value, response, ownerRevision) {
  const i = input(value, ownerRevision);
  let expectedCommitment;
  let expectedPosition;
  if (value.nextCommitment !== undefined || value.position !== undefined) {
    expectedCommitment = hash(value.nextCommitment);
    expectedPosition = unsigned(value.position);
    if (expectedPosition !== i.previousPosition + 1n) throw new Error("invalid authority request");
  }
  const uncertain = () => Object.freeze({ remoteState: "UNCERTAIN", clean: false });
  if (!response || !Array.isArray(response.Responses) || response.Responses.length !== 2) return uncertain();
  const state = response.Responses[0]?.Item;
  const ledger = response.Responses[1]?.Item;
  if (!state || !ledger) return uncertain();
  if (!matchIdentity(state, i) || !matchIdentity(ledger, i) || !eq(state, "sk", "S", "STATE") || !eq(ledger, "sk", "S", `OP#${i.operationId}`) || !eq(ledger, "operation_id", "S", i.operationId) || !eq(ledger, "operation_type", "S", i.operationType) || !eq(ledger, "expected_version", "N", i.expectedVersion.toString()) || !eq(ledger, "previous_position", "N", i.previousPosition.toString()) || !eq(ledger, "previous_commitment", "S", i.previousCommitment)) return uncertain();
  const before = i.expectedVersion < MAX_VERSION && eq(state, "version", "N", (i.expectedVersion + 1n).toString()) && eq(state, "commitment", "S", i.previousCommitment) && eq(state, "position", "N", i.previousPosition.toString());
  if (before && eq(state, "state", "S", "PREPARED") && eq(state, "operation_id", "S", i.operationId) && eq(ledger, "state", "S", "PREPARED")) return Object.freeze({ remoteState: "PREPARED", clean: false });
  if (before && eq(state, "state", "S", "CANCELLING") && eq(state, "operation_id", "S", i.operationId) && eq(ledger, "state", "S", "CANCELLING")) return Object.freeze({ remoteState: "CANCELLING", clean: false });
  if (before && eq(state, "state", "S", "CONFIRMED") && !Object.hasOwn(state, "operation_id") && eq(ledger, "state", "S", "REJECTED")) return Object.freeze({ remoteState: "REJECTED", clean: false });
  if (expectedCommitment !== undefined && i.expectedVersion <= MAX_VERSION - 2n && eq(state, "state", "S", "CONFIRMED") && !Object.hasOwn(state, "operation_id") && eq(state, "version", "N", (i.expectedVersion + 2n).toString()) && eq(state, "commitment", "S", expectedCommitment) && eq(state, "position", "N", expectedPosition.toString()) && eq(ledger, "state", "S", "CONFIRMED") && eq(ledger, "commitment", "S", expectedCommitment) && eq(ledger, "position", "N", expectedPosition.toString())) return Object.freeze({ remoteState: "CONFIRMED", clean: false });
  if (expectedCommitment !== undefined && expectedPosition === i.previousPosition + 1n && i.expectedVersion <= MAX_VERSION - 2n && eq(state, "state", "S", "CONFIRMED") && !Object.hasOwn(state, "operation_id") && eq(state, "version", "N", (i.expectedVersion + 2n).toString()) && eq(state, "commitment", "S", expectedCommitment) && eq(state, "position", "N", expectedPosition.toString()) && eq(ledger, "state", "S", "CANCELLED") && eq(ledger, "commitment", "S", expectedCommitment) && eq(ledger, "position", "N", expectedPosition.toString())) return Object.freeze({ remoteState: "CANCELLED", clean: false });
  return uncertain();
}


// Only this adapter can select the revision variant of the private builders.
// Capture the exact grant-bound payload before awaiting any table inspection.
// In particular, no recovery barrier, cancellation or tombstone is available.
export function createOwnerRevisionDynamoProtocol(identity, permit) {
  const bound = capturePlainData(identity, ["table", "installationId", "storeId", "generationId", "epochId"]);
  const base = ["operationId", "operationType", "expectedVersion", "previousCommitment", "previousPosition"];
  const full = [...base, "position", "nextCommitment"];
  function assertCurrent(payload) {
    if (assertOwnerRevisionRpcPermit(permit, bound, payload) !== true) throw new Error("invalid authority request");
  }
  assertCurrent();
  const recovery = isOwnerRevisionRecoveryPermit(permit);
  function capture(method, payload) {
    if (recovery) {
      const value = capturePlainData(payload, method === "discoverPrepared" ? [] : full);
      if (assertOwnerRevisionRecoveryMethod(permit, bound, method, value) !== true) throw new Error("invalid authority request");
      return value;
    }
    const value = capturePlainData(payload, full);
    const size = Object.keys(value).length;
    if (value.operationType !== campaignRevisionFixtureKind ||
        !((size === base.length && (method === "reserve" || method === "observe")) ||
          (size === full.length && (method === "confirm" || method === "observe")))) {
      throw new Error("invalid authority request");
    }
    assertCurrent(value);
    return value;
  }
  const request = (method, payload) => ({ ...bound, ...capture(method, payload) });
  const common = {
    capture, assertCurrent,
    confirm: value => confirmation(request("confirm", value), true),
    observe: value => snapshot(request("observe", value), true),
    inspect: (value, response) => inspectSnapshot(request("observe", value), response, true),
  };
  if (recovery) return Object.freeze({
    ...common,
    discovery(value) {
      capture("discoverPrepared", value);
      return ownerRevisionRecoveryBase(permit, bound);
    },
    inspectPrepared: (value, response) => inspectSnapshot(request("observeFinalizationPrepared", value), response, true),
  });
  return Object.freeze({ ...common, reserve: value => reservation(request("reserve", value), true) });
}
