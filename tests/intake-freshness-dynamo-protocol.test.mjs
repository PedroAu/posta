import test from "node:test";
import assert from "node:assert/strict";
import { buildFreshnessCancellationClaim, buildFreshnessCancellationFinalization, buildFreshnessRecoveryBarrier, buildFreshnessReservation, buildFreshnessConfirmation, buildFreshnessTombstone, buildFreshnessSnapshot, inspectFreshnessSnapshot } from "../server/intake/freshness-dynamo-protocol.mjs";

const base = Object.freeze({ table: "posta-authority-fixture", installationId: "install", storeId: "store", generationId: "generation", epochId: "epoch", operationId: "operation", operationType: "nonce", expectedVersion: "4", previousPosition: "7", previousCommitment: "a".repeat(64) });
const confirmed = { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "STATE" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "generation" }, epoch_id: { S: "epoch" }, version: { N: "4" }, position: { N: "7" }, commitment: { S: "a".repeat(64) }, state: { S: "CONFIRMED" } };

// Fixture-only interpreter of the restricted request subset; it does not model
// AWS availability, physical durability, credentials, IAM or external fence.
function fixture(initial = confirmed, extra = []) {
  function key(item) { return `${item.pk.S}\0${item.sk.S}`; }
  let items = new Map([initial, ...extra].map(item => [key(item), structuredClone(item)]));
  function apply(request) {
    const copy = structuredClone(items);
    for (const action of request.TransactItems) {
      const op = action.Update || action.Put;
      const original = copy.get(key(op.Key || op.Item));
      const attr = (name) => op.ExpressionAttributeNames?.[name] || name;
      const conditions = op.ConditionExpression.split(" AND ");
      const ok = conditions.every((condition) => {
        const absent = /^attribute_not_exists\((\w+)\)$/.exec(condition);
        if (absent) return !original || !Object.hasOwn(original, absent[1]);
        const match = /^([#\w]+) = (:\w+)$/.exec(condition);
        assert.ok(match, condition);
        return original && JSON.stringify(original[attr(match[1])]) === JSON.stringify(op.ExpressionAttributeValues[match[2]]);
      });
      if (!ok) return false;
      if (action.Put) copy.set(key(op.Item), structuredClone(op.Item));
      else {
        const target = structuredClone(original);
        const [set, remove] = op.UpdateExpression.replace(/^SET /, "").split(" REMOVE ");
        for (const assignment of set.split(", ")) {
          const [name, value] = assignment.split(" = ");
          target[attr(name)] = structuredClone(op.ExpressionAttributeValues[value]);
        }
        if (remove) delete target[attr(remove)];
        copy.set(key(op.Key), target);
      }
    }
    items = copy;
    return true;
  }
  return { apply, read: (name, partition = confirmed.pk.S) => structuredClone(items.get(`${partition}\0${name}`)) };
}

test("reserva e confirmação vinculam identidade, versão, posição e compromisso", () => {
  const db = fixture();
  const reserve = buildFreshnessReservation(base);
  assert.equal(db.apply(reserve), true);
  assert.equal(db.read("STATE").state.S, "PREPARED");
  assert.equal(db.read("OP#operation").previous_position.N, "7");
  const confirmation = buildFreshnessConfirmation({ ...base, position: "8", nextCommitment: "b".repeat(64) });
  assert.equal(db.apply(confirmation), true);
  assert.deepEqual(db.read("STATE").commitment, { S: "b".repeat(64) });
  assert.deepEqual(db.read("STATE").position, { N: "8" });
  assert.equal(db.read("STATE").version.N, "6");
  assert.equal(db.read("OP#operation").state.S, "CONFIRMED");
  assert.equal(db.apply(confirmation), false);
  assert.equal(db.apply(reserve), false);
});

for (const operationType of ["provider-completion", "owner-test-prepare", "owner-test-finish"]) {
  test(`${operationType} pode ser reservada, reconciliada ou cancelada pelo protocolo`, () => {
    const operation = { ...base, operationType };
    const confirmation = { ...operation, position: "8", nextCommitment: "b".repeat(64) };
    const snapshot = db => ({ Responses: [{ Item: db.read("STATE") }, { Item: db.read("OP#operation") }] });
    const finished = fixture();
    assert.equal(finished.apply(buildFreshnessReservation(operation)), true);
    assert.equal(inspectFreshnessSnapshot(operation, snapshot(finished)).remoteState, "PREPARED");
    const wrongType = operationType === "owner-test-prepare" ? "owner-test-finish" : "owner-test-prepare";
    assert.equal(finished.apply(buildFreshnessConfirmation({ ...confirmation, operationType: wrongType })), false);
    assert.equal(finished.apply(buildFreshnessConfirmation(confirmation)), true);
    assert.equal(finished.apply(buildFreshnessReservation(operation)), false);
    assert.equal(inspectFreshnessSnapshot(confirmation, snapshot(finished)).remoteState, "CONFIRMED");
    const cancelled = fixture();
    assert.equal(cancelled.apply(buildFreshnessReservation(operation)), true);
    assert.equal(cancelled.apply(buildFreshnessCancellationClaim(operation)), true);
    assert.equal(cancelled.apply(buildFreshnessCancellationFinalization(confirmation)), true);
    assert.equal(inspectFreshnessSnapshot(confirmation, snapshot(cancelled)).remoteState, "CANCELLED");
    assert.equal(inspectFreshnessSnapshot(confirmation, snapshot(cancelled)).clean, false);
  });
}

test("confirmação e observação recusam salto no journal local", () => {
  const db = fixture();
  assert.equal(db.apply(buildFreshnessReservation(base)), true);
  const ahead = { ...base, position: '9', nextCommitment: 'b'.repeat(64) };
  assert.throws(() => buildFreshnessConfirmation(ahead), /invalid authority request/);
  assert.throws(() => inspectFreshnessSnapshot(ahead, { Responses: [{ Item: db.read('STATE') }, { Item: db.read('OP#operation') }] }), /invalid authority request/);
  assert.equal(db.read('STATE').position.N, '7');
  assert.equal(db.read('STATE').state.S, 'PREPARED');
  assert.equal(db.read('OP#operation').state.S, 'PREPARED');
  assert.equal(db.apply(buildFreshnessConfirmation({ ...ahead, position: '8' })), true);
});

test("tombstone e reserva atrasada disputam atomicamente a mesma versão", () => {
  const reserve = buildFreshnessReservation(base);
  const tombstone = buildFreshnessTombstone(base);
  const first = fixture();
  assert.equal(first.apply(tombstone), true);
  assert.equal(first.apply(reserve), false);
  assert.equal(first.read("OP#operation").state.S, "REJECTED");
  const second = fixture();
  assert.equal(second.apply(reserve), true);
  assert.equal(second.apply(tombstone), false);
  assert.equal(second.read("OP#operation").state.S, "PREPARED");
});

test("barreira recuperável disputa reserva atrasada de identidade desconhecida", () => {
  const barrier = { ...base, operationId: "recovery-barrier", operationType: "checkpoint" };
  const pending = buildFreshnessReservation(base);
  const first = fixture();
  assert.equal(first.apply(buildFreshnessRecoveryBarrier(barrier)), true);
  assert.equal(first.read("STATE").state.S, "CANCELLING");
  assert.equal(first.read("OP#recovery-barrier").state.S, "CANCELLING");
  assert.equal(first.apply(pending), false);
  assert.equal(first.apply(buildFreshnessCancellationFinalization({ ...barrier, position: "8", nextCommitment: "b".repeat(64) })), true);
  assert.equal(first.apply(pending), false);
  const second = fixture();
  assert.equal(second.apply(pending), true);
  assert.equal(second.apply(buildFreshnessRecoveryBarrier(barrier)), false);
  assert.equal(second.read("OP#operation").state.S, "PREPARED");
  assert.throws(() => buildFreshnessRecoveryBarrier({ ...barrier, operationType: "nonce" }), /invalid/);
});

test("claim durável disputa confirmação e finalização avança journal sem permitir reserva concorrente", () => {
  const params = { ...base, position: "8", nextCommitment: "b".repeat(64) };
  const read = db => ({ Responses: [{ Item: db.read("STATE") }, { Item: db.read("OP#operation") }] });
  const cancelled = fixture();
  assert.equal(cancelled.apply(buildFreshnessReservation(base)), true);
  assert.equal(cancelled.apply(buildFreshnessCancellationClaim(base)), true);
  assert.equal(inspectFreshnessSnapshot(base, read(cancelled)).remoteState, "CANCELLING");
  assert.equal(cancelled.apply(buildFreshnessConfirmation(params)), false);
  assert.equal(cancelled.apply(buildFreshnessReservation({ ...base, operationId: "other" })), false);
  assert.equal(cancelled.apply(buildFreshnessCancellationFinalization(params)), true);
  assert.equal(inspectFreshnessSnapshot(params, read(cancelled)).remoteState, "CANCELLED");
  assert.equal(cancelled.read("STATE").version.N, "6");
  assert.equal(cancelled.read("STATE").position.N, "8");
  assert.equal(cancelled.apply(buildFreshnessCancellationFinalization(params)), false);
  const confirmedFirst = fixture();
  assert.equal(confirmedFirst.apply(buildFreshnessReservation(base)), true);
  assert.equal(confirmedFirst.apply(buildFreshnessConfirmation(params)), true);
  assert.equal(confirmedFirst.apply(buildFreshnessCancellationClaim(base)), false);
  assert.throws(() => buildFreshnessCancellationFinalization({ ...params, position: "9" }), /invalid/);
});

test("confirmação conflitante não avança estado nem sobrescreve ledger", () => {
  for (const mismatch of [{ storeId: "other" }, { operationType: "intent" }, { previousPosition: "6" }, { previousCommitment: "f".repeat(64) }, { generationId: "other" }]) {
    const db = fixture();
    assert.equal(db.apply(buildFreshnessReservation(base)), true);
    const before = db.read("STATE");
    const position = mismatch.previousPosition ? (BigInt(mismatch.previousPosition) + 1n).toString() : "8";
    assert.equal(db.apply(buildFreshnessConfirmation({ ...base, ...mismatch, position, nextCommitment: "b".repeat(64) })), false);
    assert.deepEqual(db.read("STATE"), before);
    assert.equal(db.read("OP#operation").state.S, "PREPARED");
  }
});

test("snapshot consulta estado e identidade da operação na mesma transação", () => {
  const snapshot = buildFreshnessSnapshot(base);
  assert.equal(snapshot.TransactItems.length, 2);
  assert.deepEqual(snapshot.TransactItems.map((action) => action.Get.Key.sk.S), ["STATE", "OP#operation"]);
  assert.ok(snapshot.TransactItems.every((action) => action.Get.TableName === base.table && action.Get.Key.pk.S === "INSTALL#install#STORE#store"));
});

test("principal e spool da mesma instalação mantêm estados independentes e geração concorrente não cria outra chave", () => {
  const spool = { ...base, storeId: "spool", operationId: "same-op" };
  const main = { ...base, storeId: "main", operationId: "same-op" };
  const spoolPk = "INSTALL#install#STORE#spool", mainPk = "INSTALL#install#STORE#main";
  const state = (store, pk) => ({ ...structuredClone(confirmed), pk: { S: pk }, store_id: { S: store } });
  const db = fixture(state("spool", spoolPk), [state("main", mainPk)]);
  assert.equal(db.apply(buildFreshnessReservation(spool)), true);
  assert.equal(db.read("STATE", mainPk).state.S, "CONFIRMED");
  assert.equal(db.apply(buildFreshnessReservation(main)), true);
  assert.equal(db.read("OP#same-op", spoolPk).store_id.S, "spool");
  assert.equal(db.read("OP#same-op", mainPk).store_id.S, "main");
  const otherGeneration = { ...spool, generationId: "other", operationId: "next-op" };
  assert.equal(buildFreshnessSnapshot(otherGeneration).TransactItems[0].Get.Key.pk.S, spoolPk);
  assert.equal(db.apply(buildFreshnessReservation(otherGeneration)), false);
  const mixed = { Responses: [{ Item: db.read("STATE", spoolPk) }, { Item: db.read("OP#same-op", mainPk) }] };
  assert.equal(inspectFreshnessSnapshot(spool, mixed).remoteState, "UNCERTAIN");
  const legacy = { Responses: [{ Item: { ...db.read("STATE", spoolPk), pk: { S: "INSTALL#install" } } }, { Item: { ...db.read("OP#same-op", spoolPk), pk: { S: "INSTALL#install" } } }] };
  assert.equal(inspectFreshnessSnapshot(spool, legacy).remoteState, "UNCERTAIN");
});

test("requisições usam itens distintos e não incluem aliases ou valores não utilizados", () => {
  const requests = [buildFreshnessReservation(base), buildFreshnessRecoveryBarrier({ ...base, operationType: "checkpoint" }), buildFreshnessTombstone(base), buildFreshnessCancellationClaim(base), buildFreshnessCancellationFinalization({ ...base, position: "8", nextCommitment: "b".repeat(64) }), buildFreshnessConfirmation({ ...base, position: "8", nextCommitment: "b".repeat(64) })];
  for (const request of requests) {
    const [first, second] = request.TransactItems;
    const a = first.Update.Key;
    const b = (second.Put || second.Update).Item || second.Update.Key;
    assert.notDeepEqual(a.sk, b.sk);
    for (const action of request.TransactItems) {
      const operation = action.Update || action.Put;
      const expression = `${operation.ConditionExpression} ${operation.UpdateExpression || ""}`;
      for (const placeholder of Object.keys(operation.ExpressionAttributeValues || {})) assert.ok(expression.includes(placeholder), `unused value ${placeholder}`);
      for (const alias of Object.keys(operation.ExpressionAttributeNames || {})) assert.ok(expression.includes(alias), `unused alias ${alias}`);
      for (const placeholder of expression.match(/:[A-Za-z][A-Za-z0-9]*/g) || []) assert.ok(Object.hasOwn(operation.ExpressionAttributeValues || {}, placeholder), `missing value ${placeholder}`);
      for (const alias of expression.match(/#[A-Za-z][A-Za-z0-9]*/g) || []) assert.ok(Object.hasOwn(operation.ExpressionAttributeNames || {}, alias), `missing alias ${alias}`);
    }
  }
});

test("fotografia só classifica estado externo exato e jamais declara limpeza", () => {
  const params = { ...base, position: "8", nextCommitment: "b".repeat(64) };
  const db = fixture();
  const response = () => ({ Responses: [{ Item: db.read("STATE") }, { Item: db.read("OP#operation") }] });
  assert.deepEqual(inspectFreshnessSnapshot(params, response()), { remoteState: "UNCERTAIN", clean: false });
  assert.equal(db.apply(buildFreshnessReservation(base)), true);
  assert.deepEqual(inspectFreshnessSnapshot(params, response()), { remoteState: "PREPARED", clean: false });
  assert.equal(db.apply(buildFreshnessConfirmation(params)), true);
  assert.deepEqual(inspectFreshnessSnapshot(params, response()), { remoteState: "CONFIRMED", clean: false });
  const divergent = response();
  divergent.Responses[1].Item.commitment = { S: "f".repeat(64) };
  assert.deepEqual(inspectFreshnessSnapshot(params, divergent), { remoteState: "UNCERTAIN", clean: false });
  assert.deepEqual(inspectFreshnessSnapshot(params, { Responses: [{}] }), { remoteState: "UNCERTAIN", clean: false });
  const fenced = fixture();
  assert.equal(fenced.apply(buildFreshnessTombstone(base)), true);
  assert.deepEqual(inspectFreshnessSnapshot(params, { Responses: [{ Item: fenced.read("STATE") }, { Item: fenced.read("OP#operation") }] }), { remoteState: "REJECTED", clean: false });
});

test("identidades, versão u64 e posição rejeitam dados ambíguos", () => {
  for (const change of [{ operationId: "token@example.com" }, { table: "x" }, { expectedVersion: "01" }, { expectedVersion: "18446744073709551615" }, { previousPosition: "-1" }, { previousCommitment: "f".repeat(63) }, { operationType: "unknown" }]) {
    assert.throws(() => buildFreshnessReservation({ ...base, ...change }), /invalid|exhausted/);
  }
  for (const position of ["7", "6", "18446744073709551616", "01", "-1"]) {
    assert.throws(() => buildFreshnessConfirmation({ ...base, position, nextCommitment: "b".repeat(64) }), /invalid/);
  }
});

test("exaustão u64 nunca cria reserva sem espaço para confirmar; tombstone usa um incremento", () => {
  const max = (1n << 64n) - 1n;
  const near = { ...base, expectedVersion: (max - 2n).toString(), previousPosition: (max - 1n).toString() };
  const initial = { ...confirmed, version: { N: near.expectedVersion }, position: { N: near.previousPosition } };
  const params = { ...near, position: max.toString(), nextCommitment: "b".repeat(64) };
  const db = fixture(initial);
  assert.equal(db.apply(buildFreshnessReservation(near)), true);
  const preparedSnapshot = { Responses: [{ Item: db.read("STATE") }, { Item: db.read("OP#operation") }] };
  assert.deepEqual(inspectFreshnessSnapshot(near, preparedSnapshot), { remoteState: "PREPARED", clean: false });
  assert.equal(db.apply(buildFreshnessConfirmation(params)), true);
  assert.equal(db.read("STATE").version.N, max.toString());
  assert.equal(db.read("STATE").position.N, max.toString());
  assert.deepEqual(inspectFreshnessSnapshot(params, { Responses: [{ Item: db.read("STATE") }, { Item: db.read("OP#operation") }] }), { remoteState: "CONFIRMED", clean: false });
  assert.throws(() => buildFreshnessReservation({ ...base, expectedVersion: (max - 1n).toString() }), /exhausted/);
  assert.throws(() => buildFreshnessReservation({ ...base, expectedVersion: max.toString() }), /exhausted/);
  assert.throws(() => buildFreshnessReservation({ ...base, previousPosition: max.toString() }), /exhausted/);
  const last = { ...base, expectedVersion: (max - 1n).toString(), previousPosition: max.toString() };
  const tombstoned = fixture({ ...confirmed, version: { N: last.expectedVersion }, position: { N: last.previousPosition } });
  assert.equal(tombstoned.apply(buildFreshnessTombstone(last)), true);
  assert.deepEqual(inspectFreshnessSnapshot(last, { Responses: [{ Item: tombstoned.read("STATE") }, { Item: tombstoned.read("OP#operation") }] }), { remoteState: "REJECTED", clean: false });
  assert.throws(() => buildFreshnessTombstone({ ...base, expectedVersion: max.toString() }), /exhausted/);
  assert.throws(() => buildFreshnessConfirmation({ ...base, expectedVersion: (max - 1n).toString(), position: "8", nextCommitment: "b".repeat(64) }), /exhausted/);
});

test("reserva pré-existente na fronteira pode ser observada sem inferir confirmação", () => {
  const max = (1n << 64n) - 1n;
  const oldRequest = { ...base, expectedVersion: (max - 1n).toString() };
  const state = { ...confirmed, version: { N: max.toString() }, state: { S: "PREPARED" }, operation_id: { S: oldRequest.operationId } };
  const ledger = { ...buildFreshnessReservation(base).TransactItems[1].Put.Item, expected_version: { N: oldRequest.expectedVersion } };
  const snapshot = { Responses: [{ Item: state }, { Item: ledger }] };
  assert.doesNotThrow(() => buildFreshnessSnapshot(oldRequest));
  assert.deepEqual(inspectFreshnessSnapshot(oldRequest, snapshot), { remoteState: "PREPARED", clean: false });
  assert.deepEqual(inspectFreshnessSnapshot({ ...base, expectedVersion: max.toString() }, snapshot), { remoteState: "UNCERTAIN", clean: false });
  assert.deepEqual(inspectFreshnessSnapshot(oldRequest, { Responses: [{ Item: state }, {}] }), { remoteState: "UNCERTAIN", clean: false });
  const impossibleState = { ...state, version: { N: (max + 1n).toString() } };
  const impossibleLedger = { ...ledger, expected_version: { N: max.toString() } };
  assert.deepEqual(inspectFreshnessSnapshot({ ...base, expectedVersion: max.toString() }, { Responses: [{ Item: impossibleState }, { Item: impossibleLedger }] }), { remoteState: "UNCERTAIN", clean: false });
});
