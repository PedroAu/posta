// Isolated FD6 fixture only. Reconstruct the Lambda-side witness bindings in
// this process without instantiating an SDK client or forwarding credentials.
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { requireSynchronousGuard } from '../../server/intake/guard-result.mjs';
import { createOwnerRevisionDynamoAuthority } from '../../server/intake/inspected-dynamo-authority.mjs';
import { createOperationalV2SignedWitness } from '../../server/intake/operational-v2-signed-witness.mjs';
import { resolveOperationalV2UnifiedWitnessBindings } from '../../server/intake/operational-v2-unified-witness-bindings.mjs';
import { createOperationalV2WitnessObserverClient } from '../../server/intake/operational-v2-witness-observer-client.mjs';
import { singleAttemptRetryStrategy } from '../../server/intake/single-attempt-retry.mjs';
import { parseStrictJson } from '../../server/intake/strict-json.mjs';

async function backendRole(task) {
  const coordinator = process.env.NODE_ENV === 'production';
  if (coordinator) {
    assert.equal(process.env.POSTA_INTAKE_ROLE,'coordinator');
    assert.equal(process.env.POSTA_TEST_SLICE,undefined);
  } else {
    assert.equal(process.env.NODE_ENV,'test');
    assert.equal(process.env.POSTA_TEST_SLICE,'1');
  }
  assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
  process.env.NODE_ENV = 'production';
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'synthetic-owner-revision-cas';
  delete process.env.POSTA_TEST_SLICE;
  try { return await task(); }
  finally {
    process.env.NODE_ENV = coordinator ? 'production' : 'test';
    if (!coordinator) process.env.POSTA_TEST_SLICE = '1';
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  }
}

export async function resolveRevisionWitnessBindings({ artifacts, environment }, send) {
  const previous = globalThis.fetch;
  const opened = [];
  const bytes = key => Buffer.from(artifacts[key]);
  const json = (data, maxDepth) => parseStrictJson(data, { maxBytes:16384, maxDepth });
  function witness(kind) {
    const plan = json(bytes(kind+'PlanBytes'), 24);
    const pinsBytes = bytes(kind+'WitnessPinsBytes');
    const pins = json(pinsBytes, 4);
    const endpoint = environment[kind+'WitnessEndpoint'];
    assert.equal(endpoint, 'https://'+kind+'-witness.example.com/v2/witness/observe');
    const observerClient = createOperationalV2WitnessObserverClient({
      endpoint, timeoutMs:5000, maxResponseBytes:16384,
      serviceTokenClientId:environment[kind+'ServiceTokenClientId'],
      serviceTokenClientSecret:environment[kind+'ServiceTokenClientSecret'],
    });
    opened.push(observerClient);
    const signed = createOperationalV2SignedWitness({
      ...pins, plan, pinsBytes, publicKey:createPublicKey(artifacts[kind+'WitnessPublicKeyPem']),
      observerClient, timeoutMs:6000,
    });
    opened.push(signed);
    return { plan, signed };
  }
  try {
    globalThis.fetch = async (url, init) => {
      const body = await send('observer', url.toString(), init.body);
      assert.equal(typeof body, 'string');
      return new Response(body, { status:200, headers:{
        'content-type':'application/json', 'content-length':String(Buffer.byteLength(body)),
      } });
    };
    const main = witness('main'), dlq = witness('dlq');
    return await resolveOperationalV2UnifiedWitnessBindings({
      mainPlan:main.plan, dlqPlan:dlq.plan, mainWitness:main.signed, dlqWitness:dlq.signed,
      mainBundleBytes:bytes('mainBundleBytes'), dlqBundleBytes:bytes('dlqBundleBytes'),
      administrativePublicKeyPem:artifacts.administrativePublicKeyPem,
    });
  } finally {
    try { await Promise.all(opened.map(resource => resource.closeAndWait())); }
    finally { globalThis.fetch = previous; }
  }
}

export async function createRevisionBackend(data, verifiedHandover, call, permit, check) {
  const guard = () => requireSynchronousGuard(check(), 'revision fixture unavailable');
  async function send(...args) {
    guard();
    const result = await call(...args);
    guard();
    return result;
  }
  const authority = await backendRole(async () => {
    guard();
    const bindings = await resolveRevisionWitnessBindings(data, send);
    guard();
    return createOwnerRevisionDynamoAuthority({
      bindings, verifiedHandover, assertDispatchAllowed:guard, timeoutMs:5000,
      client:{
        config:{ retryStrategy:async () => singleAttemptRetryStrategy },
        send(command) {
          const name = command.constructor.name;
          assert.ok(['DescribeTableCommand', 'TransactGetItemsCommand', 'TransactWriteItemsCommand'].includes(name));
          return send('dynamo', name, command.input);
        },
      },
    }, permit);
  });
  return Object.freeze({
    async rpc(method, payload) {
      assert.ok(['reserve', 'observe', 'confirm', 'discoverPrepared', 'observeFinalizationPrepared'].includes(method));
      assert.ok(Object.hasOwn(authority, method));
      return backendRole(() => authority[method](payload));
    },
    close:() => authority.closeAndWait(),
  });
}
