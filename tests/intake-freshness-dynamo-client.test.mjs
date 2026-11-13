import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { DynamoDBClient, TransactGetItemsCommand, TransactWriteItemsCommand } from "@aws-sdk/client-dynamodb";
import { createFreshnessDynamoClient, singleAttemptRetryStrategy } from "../server/intake/freshness-dynamo-client.mjs";
import { createFreshnessDynamoClientCore } from "../server/intake/freshness-dynamo-client-core.mjs";

const identity = Object.freeze({ table: "posta-authority-fixture", installationId: "install", storeId: "store", generationId: "gen", epochId: "epoch" });
const operation = Object.freeze({ operationId: "op", operationType: "nonce", expectedVersion: "4", previousCommitment: "a".repeat(64), previousPosition: "7" });
const confirmation = Object.freeze({ ...operation, position: "8", nextCommitment: "b".repeat(64) });
const success = () => ({ $metadata: { httpStatusCode: 200 } });
const fixture = (send) => ({ send });
const open = (client, timeoutMs = 100) => createFreshnessDynamoClientCore({ client, identity, timeoutMs });

test("SDK recebe comandos restritos com identidade fixa e nenhuma decisão operacional", async () => {
  const calls = [];
  const adapter = open(fixture(async (command, options) => { calls.push({ command, options }); return success(); }));
  for (const [method, value] of [["reserve", operation], ["confirm", confirmation], ["claimCancellation", operation], ["finalizeCancellation", confirmation], ["installRecoveryBarrier", { ...operation, operationType: "checkpoint" }]]) {
    assert.deepEqual(await adapter[method](value), { transport: "RESPONSE_RECEIVED", remoteState: "UNCERTAIN", clean: false, admission: false, ack: false });
  }
  assert.equal(calls.length, 5);
  assert.equal(Object.hasOwn(adapter, "tombstone"), false);
  for (const { command, options } of calls) {
    assert.ok(command instanceof TransactWriteItemsCommand);
    assert.equal(command.input.TransactItems.length, 2);
    assert.ok(command.input.TransactItems.every((action) => (action.Update || action.Put).TableName === identity.table));
    assert.match(command.input.ClientRequestToken, /^[a-f0-9]{36}$/);
    assert.ok(options.abortSignal instanceof AbortSignal);
  }
  assert.equal(new Set(calls.map(({ command }) => command.input.ClientRequestToken)).size, 5);
  adapter.close();
  await assert.rejects(adapter.reserve(operation), /authority unavailable/);
});

test("snapshot transacional só informa estado observado, sem liberar envio ou ACK", async () => {
  const response = { $metadata: { httpStatusCode: 200 }, Responses: [
    { Item: { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "STATE" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" }, epoch_id: { S: "epoch" }, version: { N: "5" }, position: { N: "7" }, commitment: { S: "a".repeat(64) }, state: { S: "PREPARED" }, operation_id: { S: "op" } } },
    { Item: { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "OP#op" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" }, epoch_id: { S: "epoch" }, operation_id: { S: "op" }, operation_type: { S: "nonce" }, expected_version: { N: "4" }, previous_position: { N: "7" }, previous_commitment: { S: "a".repeat(64) }, state: { S: "PREPARED" } } },
  ] };
  const adapter = open(fixture(async (command) => { assert.ok(command instanceof TransactGetItemsCommand); return response; }));
  assert.deepEqual(await adapter.observe(operation), { transport: "RESPONSE_RECEIVED", remoteState: "PREPARED", clean: false, admission: false, ack: false });
  response.Responses[1] = {};
  assert.equal((await adapter.observe(operation)).remoteState, "UNCERTAIN");
});

test("descobre reserva pendente pela autoridade com snapshot coordenado e sem conceder permissão", async () => {
  const state = { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "STATE" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" }, epoch_id: { S: "epoch" }, version: { N: "5" }, position: { N: "7" }, commitment: { S: "a".repeat(64) }, state: { S: "PREPARED" }, operation_id: { S: "op" } };
  const ledger = { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "OP#op" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" }, epoch_id: { S: "epoch" }, operation_id: { S: "op" }, operation_type: { S: "nonce" }, expected_version: { N: "4" }, previous_position: { N: "7" }, previous_commitment: { S: "a".repeat(64) }, state: { S: "PREPARED" } };
  let calls = 0;
  const adapter = open(fixture(async (command) => {
    assert.ok(command instanceof TransactGetItemsCommand);
    calls++;
    if (calls === 1) { assert.equal(command.input.TransactItems.length, 1); return { ...success(), Responses: [{ Item: state }] }; }
    assert.equal(command.input.TransactItems[1].Get.Key.sk.S, "OP#op");
    return { ...success(), Responses: [{ Item: state }, { Item: ledger }] };
  }));
  assert.deepEqual(await adapter.discoverPrepared(), { transport: "RESPONSE_RECEIVED", remoteState: "PREPARED", clean: false, admission: false, ack: false, operation });
  assert.equal(calls, 2);
  const cancelledState = { ...state, state: { S: "CANCELLING" } };
  const cancelledLedger = { ...ledger, state: { S: "CANCELLING" } };
  let cancellingCalls = 0;
  const cancelling = open(fixture(async () => ++cancellingCalls === 1 ? { ...success(), Responses: [{ Item: cancelledState }] } : { ...success(), Responses: [{ Item: cancelledState }, { Item: cancelledLedger }] }));
  assert.deepEqual(await cancelling.discoverPrepared(), { transport: "RESPONSE_RECEIVED", remoteState: "CANCELLING", clean: false, admission: false, ack: false, operation });
  for (const altered of [
    [{ ...state, state: { S: "CONFIRMED" } }, ledger],
    [{ ...state, operation_id: { S: "other" } }, ledger],
    [state, { ...ledger, generation_id: { S: "other" } }],
    [state, { ...ledger, expected_version: { N: "3" } }],
  ]) {
    let index = 0;
    const raced = open(fixture(async () => ++index === 1
      ? { ...success(), Responses: [{ Item: state }] }
      : { ...success(), Responses: altered.map((Item) => ({ Item })) }));
    const observed = await raced.discoverPrepared();
    assert.equal(observed.remoteState, "UNCERTAIN");
    assert.equal(observed.ack, false);
    assert.equal(Object.hasOwn(observed, "operation"), false);
  }
});

test("descoberta de conclusão do provedor preserva o tipo para reconciliação", async () => {
  const state = { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "STATE" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" }, epoch_id: { S: "epoch" }, version: { N: "5" }, position: { N: "7" }, commitment: { S: "a".repeat(64) }, state: { S: "PREPARED" }, operation_id: { S: "op" } };
  const ledger = { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "OP#op" }, protocol: { N: "1" }, installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" }, epoch_id: { S: "epoch" }, operation_id: { S: "op" }, operation_type: { S: "provider-completion" }, expected_version: { N: "4" }, previous_position: { N: "7" }, previous_commitment: { S: "a".repeat(64) }, state: { S: "PREPARED" } };
  let calls = 0;
  const adapter = open(fixture(async () => ++calls === 1
    ? { ...success(), Responses: [{ Item: state }] }
    : { ...success(), Responses: [{ Item: state }, { Item: ledger }] }));
  const observed = await adapter.discoverPrepared();
  assert.deepEqual(observed.operation, { ...operation, operationType: "provider-completion" });
  assert.equal(observed.remoteState, "PREPARED");
  assert.equal(observed.clean, false);
  assert.equal(observed.ack, false);
  adapter.close();
});

test("descoberta não confunde ausência, corrida ou identidade divergente com operação preparada", async () => {
  for (const first of [{}, { state: { S: "CONFIRMED" } }, { state: { S: "PREPARED" }, operation_id: { S: "invalid#id" } }]) {
    let calls = 0;
    const adapter = open(fixture(async () => { calls++; return { ...success(), Responses: [{ Item: first }] }; }));
    const observed = await adapter.discoverPrepared();
    assert.equal(observed.remoteState, "UNCERTAIN");
    assert.equal(observed.ack, false);
    assert.equal(calls, 1);
  }
  const hint = { state: { S: "PREPARED" }, operation_id: { S: "op" } };
  for (const response of [ { Responses: [{ Item: hint }, {}] }, { Responses: [{ Item: { ...hint, installation_id: { S: "outra" } } }, {}] }, { Responses: [] } ]) {
    let calls = 0;
    const adapter = open(fixture(async () => ++calls === 1 ? { ...success(), Responses: [{ Item: hint }] } : { ...success(), ...response }));
    const observed = await adapter.discoverPrepared();
    assert.equal(observed.remoteState, "UNCERTAIN");
    assert.equal(observed.ack, false);
    assert.equal(Object.hasOwn(observed, "operation"), false);
  }
});

test("resposta perdida, conflito ou status ausente bloqueiam novas escritas e não revelam erros", async () => {
  for (const behavior of [() => { throw new Error("segredo-na-excecao"); }, () => ({}), () => ({ $metadata: { httpStatusCode: 500 } })]) {
    let calls = 0;
    const adapter = open(fixture(async () => { calls++; return behavior(); }));
    assert.deepEqual(await adapter.reserve(operation), { transport: "UNKNOWN", remoteState: "UNCERTAIN", clean: false, admission: false, ack: false });
    await assert.rejects(adapter.confirm(confirmation), /authority unavailable/);
    assert.equal(calls, 1);
    assert.equal((await adapter.observe(operation)).remoteState, "UNCERTAIN");
  }
});

test("timeout não presume cancelamento remoto e impede nova mutação", async () => {
  let finish;
  let signal;
  const pending = new Promise((resolve) => { finish = resolve; });
  const adapter = open(fixture((_command, options) => { signal = options.abortSignal; return pending; }), 15);
  assert.equal((await adapter.reserve(operation)).transport, "UNKNOWN");
  assert.equal(signal.aborted, true);
  await assert.rejects(adapter.claimCancellation(operation), /authority unavailable/);
  // A late completion is possible even after timeout/abort and does not alter
  // the returned result or reopen the adapter for writes.
  finish(success());
  await Promise.resolve();
  await assert.rejects(adapter.reserve(operation), /authority unavailable/);
});

test("recusa entrada arbitrária, impede send após close e trata concorrência", async () => {
  const getter = { ...operation };
  Object.defineProperty(getter, "operationId", { get() { throw new Error("getter invoked"); }, enumerable: true });
  const valid = open(fixture(async () => success()));
  await assert.rejects(valid.reserve(getter), /invalid authority configuration/);
  await assert.rejects(valid.reserve({ ...operation, table: "outra" }), /invalid authority configuration/);
  let calls = 0;
  const closed = open(fixture(async () => { calls++; return success(); }));
  const closedPending = closed.reserve(operation);
  closed.close();
  assert.equal((await closedPending).transport, "UNKNOWN");
  assert.equal(calls, 0);
  let finish;
  const busy = open(fixture(() => new Promise((resolve) => { finish = resolve; })));
  const first = busy.reserve(operation);
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(busy.observe(operation), /authority unavailable/);
  busy.close();
  finish(success());
  assert.equal((await first).transport, "UNKNOWN");
});

test('recusa proxies de configuração e operação sem executar suas armadilhas', async () => {
  let traps = 0, sends = 0;
  const trap = { getPrototypeOf(target) { traps++; return Reflect.getPrototypeOf(target); }, ownKeys(target) { traps++; return Reflect.ownKeys(target); }, getOwnPropertyDescriptor(target, key) { traps++; return Reflect.getOwnPropertyDescriptor(target, key); } };
  const proxy = value => new Proxy(value, trap);
  const client = fixture(async () => { sends++; return success(); });
  assert.throws(() => createFreshnessDynamoClientCore({ client, identity: proxy({ ...identity }), timeoutMs: 100 }), /invalid authority configuration/);
  assert.throws(() => createFreshnessDynamoClient(proxy({ identity, region: 'us-east-2', timeoutMs: 100 })), /invalid authority configuration/);
  const adapter = open(client);
  await assert.rejects(adapter.reserve(proxy({ ...operation })), /invalid authority configuration/);
  await assert.rejects(adapter.observe(proxy({ ...operation })), /invalid authority configuration/);
  assert.equal(traps, 0);
  assert.equal(sends, 0);
  adapter.close();
});

test("factory runtime não aceita cliente ou política de retry fornecidos pelo chamador", () => {
  for (const extra of [{ client: fixture(async () => success()) }, { maxAttempts: 9 }, { retryStrategy: {} }, { requestHandler: {} }, { endpoint: "https://example.invalid" }]) {
    assert.throws(() => createFreshnessDynamoClient({ identity, region: "us-east-2", timeoutMs: 100, ...extra }), /invalid authority configuration/);
  }
  const adapter = createFreshnessDynamoClient({ identity, region: "us-east-2", timeoutMs: 100 });
  assert.equal(Object.isFrozen(adapter), true);
  adapter.close();
});

test("factory ativa a opção do SDK para ignorar endpoints configurados", async () => {
  const previousSend = DynamoDBClient.prototype.send;
  let resolvedOption;
  DynamoDBClient.prototype.send = async function () {
    resolvedOption = this.config.ignoreConfiguredEndpointUrls;
    return success();
  };
  const adapter = createFreshnessDynamoClient({ identity, region: 'us-east-2', timeoutMs: 1000 });
  try {
    assert.equal((await adapter.reserve(operation)).transport, 'RESPONSE_RECEIVED');
    assert.equal(resolvedOption, true);
  } finally {
    adapter.close();
    DynamoDBClient.prototype.send = previousSend;
  }
});

test("SDK ignora endpoint de ambiente quando a opção correta está ativa", async () => {
  const previous = process.env.AWS_ENDPOINT_URL_DYNAMODB;
  process.env.AWS_ENDPOINT_URL_DYNAMODB = 'http://127.0.0.1:9';
  let observedHost;
  const sdk = new DynamoDBClient({
    region: 'us-east-2', ignoreConfiguredEndpointUrls: true,
    credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
    maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy,
    requestHandler: { handle: async request => { observedHost = request.hostname; return { response: { statusCode: 200, headers: {}, body: Readable.from(['{}']) } }; } },
  });
  const adapter = open(sdk, 2000);
  try {
    assert.equal((await adapter.reserve(operation)).transport, 'RESPONSE_RECEIVED');
    assert.equal(observedHost, 'dynamodb.us-east-2.amazonaws.com');
  } finally {
    adapter.close(); sdk.destroy();
    if (previous === undefined) delete process.env.AWS_ENDPOINT_URL_DYNAMODB;
    else process.env.AWS_ENDPOINT_URL_DYNAMODB = previous;
  }
});

test("SDK oficial com estratégia fixa não repete HTTP 500 mesmo se maxAttempts for mutável", async () => {
  let attempts = 0;
  let maxAttemptQueries = 0;
  const sdk = new DynamoDBClient({
    region: "us-east-2",
    endpoint: "https://example.invalid",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    maxAttempts: async () => { maxAttemptQueries++; return maxAttemptQueries === 1 ? 1 : 2; },
    retryStrategy: singleAttemptRetryStrategy,
    requestHandler: {
      handle: async () => {
        attempts++;
        return { response: { statusCode: attempts === 1 ? 500 : 200, headers: {}, body: Readable.from(["{}"] ) } };
      },
    },
  });
  const adapter = open(sdk, 2000);
  assert.equal((await adapter.reserve(operation)).transport, "UNKNOWN");
  assert.equal(attempts, 1);
  await assert.rejects(adapter.reserve(operation), /authority unavailable/);
  adapter.close();
  sdk.destroy();
});

test("head observation binds the current committed state to the installation, generation and exact version", async () => {
  const head = { expectedVersion: "4", previousPosition: "7", previousCommitment: "a".repeat(64) };
  const valid = { pk: { S: "INSTALL#install#STORE#store" }, sk: { S: "STATE" }, protocol: { N: "1" },
    installation_id: { S: "install" }, store_id: { S: "store" }, generation_id: { S: "gen" },
    epoch_id: { S: "epoch" }, version: { N: "4" }, position: { N: "7" }, commitment: { S: head.previousCommitment }, state: { S: "CONFIRMED" } };
  let items = [{ Item: valid }], reads = 0;
  const adapter = open(fixture(async command => {
    reads++;
    assert.ok(command instanceof TransactGetItemsCommand);
    assert.deepEqual(command.input.TransactItems, [{ Get: { TableName: identity.table, Key: { pk: valid.pk, sk: valid.sk } } }]);
    return { ...success(), Responses: items };
  }));
  try {
    assert.equal((await adapter.observeHead(head)).remoteState, "CONFIRMED");
    for (const changes of [{ state: { S: "PREPARED" } }, { version: { N: "6" } }, { position: { N: "5" } },
      { commitment: { S: "c".repeat(64) } }, { epoch_id: { S: "old" } }, { generation_id: { S: "other" } },
      { pk: { S: "other" } }, { sk: { S: "OP#old" } }, { installation_id: { S: "other" } },
      { operation_id: { S: "pending" } }, { protocol: { N: "1", S: "1" } }]) {
      items = [{ Item: { ...valid, ...changes } }];
      assert.equal((await adapter.observeHead(head)).remoteState, "UNCERTAIN");
    }
    items = [];
    assert.equal((await adapter.observeHead(head)).remoteState, "UNCERTAIN");
    const before = reads;
    await assert.rejects(adapter.observeHead({ ...head, table: "other" }));
    await assert.rejects(adapter.observeHead({ ...head, previousPosition: "-1" }));
    assert.equal(reads, before);
  } finally { adapter.close(); }
});
