import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  buildOperationalV2AuthorityRequest, buildOperationalV2AuthorityResponse,
  captureOperationalV2AuthorityRequest, captureOperationalV2AuthorityResponse,
  deriveOperationalV2AuthorityIdentity,
} from '../server/intake/operational-v2-authority-protocol.mjs';
import {
  createOperationalV2DispatchChannelFixture, createOperationalV2DispatchClient,
  dispatchOwnerRevisionRpc,
} from '../server/intake/operational-v2-dispatch-client.mjs';
import {
  beginOwnerRevisionScope, endOwnerRevisionScope, negotiateOwnerRevisionWrite,
} from '../server/intake/operational-owner-revision-scope.mjs';
import { bindOwnerRevisionRequest } from '../server/intake/owner-revision-operation.mjs';
import { createOwnerRevisionRpcPermit } from '../server/intake/owner-revision-rpc-scope.mjs';
import { createOperationalV2AuthorityFixture, operationalV2AuthorityFixtureIdentity } from './helpers/operational-v2-authority-fixture.mjs';

const { installationId, storeId, generationId, epochId } = operationalV2AuthorityFixtureIdentity;
const archive = {
  installationId, storeId, generationId, epochId, tenantId: 'tenant', policyVersion: 'v1.0',
  mainDev: '0', mainIno: '7', actor: 'owner:1', campaign: 'camp:1', schemaVersion: '0019', checkpointVersion: 2,
  planSha256: 'c629cc6c706cb25253a7a64a17f87d23cec6403c2341ab43aad4a235aa2ec068',
  catalogueSha256: 'f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084',
  anchorSha256: 'a'.repeat(64), originSha256: 'b'.repeat(64),
};
const selection = { archive, activeMainDev: '0', activeMainIno: '8' };
const binding = bindOwnerRevisionRequest(selection, {
  installationId, storeId, tenant: archive.tenantId, actor: archive.actor, campaign: archive.campaign,
  operationId: 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa', payload: { action: 'approve', revision: 'revision:1' },
});
const refused = /unavailable/i;
const responseResult = remoteState => ({
  transport: 'RESPONSE_RECEIVED', remoteState, clean: false, admission: false, ack: false,
});

async function exercise() {
  const buffer = Buffer.alloc(4097);
  const session = await negotiateOwnerRevisionWrite(JSON.parse(buffer.subarray(0, readSync(8, buffer))));
  process.env.AWS_LAMBDA_FUNCTION_NAME = 'posta-rpc-negative-fixture';
  const f = await createOperationalV2AuthorityFixture();
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  const { bindings, verifiedHandover } = f;
  const identity = deriveOperationalV2AuthorityIdentity(f);
  const predecessor = verifiedHandover.payload.newGenesis;
  const head = { version: predecessor.version, position: predecessor.position, commitment: predecessor.commitment };
  const payload = { operationId: binding.operationId, operationType: 'campaign-revision',
    expectedVersion: head.version, previousPosition: head.position, previousCommitment: head.commitment };
  const scope = await beginOwnerRevisionScope(session, selection, binding);
  const permit = createOwnerRevisionRpcPermit(session, scope, selection, binding, head);
  let calls = 0;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  const channel = createOperationalV2DispatchChannelFixture({
    async exchange(method, body, check, scopedPermit) {
      assert.equal(scopedPermit, permit);
      check();
      const req = captureOperationalV2AuthorityRequest(method, JSON.parse(body), scopedPermit);
      assert.deepEqual(Object.keys(req), ['protocol', 'requestId', 'identity', 'payload']);
      const result = responseResult(method === 'reserve' ? 'UNCERTAIN' : 'PREPARED');
      const reply = buildOperationalV2AuthorityResponse(method, req, body, result, scopedPermit);
      calls++;
      if (method === 'observe') {
        entered.resolve();
        await resume.promise;
      }
      // Deliberately omit the fixture's own checkpoint after the await.
      // The client must independently refuse a reply after revocation.
      return Buffer.from(JSON.stringify(reply));
    },
  });
  process.env.NODE_ENV = 'production';
  delete process.env.POSTA_TEST_SLICE;
  const client = createOperationalV2DispatchClient({ bindings, verifiedHandover, channel });
  await assert.rejects(client.reserve(payload), refused);
  await assert.rejects(dispatchOwnerRevisionRpc(client, undefined, 'reserve', payload), refused);
  await assert.rejects(dispatchOwnerRevisionRpc(client, { ...permit }, 'reserve', payload), refused);
  await assert.rejects(dispatchOwnerRevisionRpc({ ...client }, permit, 'reserve', payload), refused);
  for (const method of ['discoverPrepared', 'observeHead', 'observeFinalization', 'observeFinalizationPrepared',
    'claimCancellation', 'finalizeCancellation', 'installRecoveryBarrier']) {
    await assert.rejects(dispatchOwnerRevisionRpc(client, permit, method, payload), refused);
  }
  for (const changed of [{ operationType: 'auth-session' }, { operationId: 'f'.repeat(64) },
    { expectedVersion: String(BigInt(head.version) + 1n) }]) {
    await assert.rejects(dispatchOwnerRevisionRpc(client, permit, 'reserve', { ...payload, ...changed }), refused);
  }
  // A live review grant and a plausible next hash cannot replace a durable commit.
  const premature = { ...payload, position:String(BigInt(head.position)+1n), nextCommitment:'e'.repeat(64) };
  await assert.rejects(dispatchOwnerRevisionRpc(client, permit, 'confirm', premature), refused);
  const request = buildOperationalV2AuthorityRequest({ method: 'reserve', identity, payload }, permit);
  const body = JSON.stringify(request);
  const reply = buildOperationalV2AuthorityResponse('reserve', request, body, responseResult('UNCERTAIN'), permit);
  assert.throws(() => captureOperationalV2AuthorityRequest('reserve', {
    ...request, identity: { ...identity, generationId: 'other-generation' },
  }, permit), refused);
  assert.throws(() => buildOperationalV2AuthorityResponse('reserve', request, body, reply.result), refused);
  assert.throws(() => captureOperationalV2AuthorityResponse('reserve', request, body, reply), refused);
  const changed = JSON.stringify({ ...request, payload: { ...payload, operationId: 'f'.repeat(64) } });
  assert.throws(() => buildOperationalV2AuthorityResponse('reserve', request, changed, reply.result, permit), refused);
  assert.throws(() => captureOperationalV2AuthorityResponse('reserve', request, changed, reply, permit), refused);
  assert.equal(calls, 0);

  assert.deepEqual(await dispatchOwnerRevisionRpc(client, permit, 'reserve', payload), responseResult('UNCERTAIN'));
  const pending = dispatchOwnerRevisionRpc(client, permit, 'observe', payload);
  await entered.promise;
  await endOwnerRevisionScope(session, scope, selection, binding);
  resume.resolve();
  assert.deepEqual(await pending, { ...responseResult('UNCERTAIN'), transport: 'UNKNOWN' });
  assert.equal(client.status().channelBroken, true);
  assert.equal(client.status().uncertain, true);
  assert.equal(calls, 2);
  await assert.rejects(dispatchOwnerRevisionRpc(client, permit, 'observe', payload), refused);
  await client.closeAndWait();
}

if (process.argv[2] === 'grant-rpc-negative') {
  await exercise();
  process.stdout.write('closed\n');
} else {
  test('four V2 entry points reject a campaign revision without an explicit permit in production', async () => {
    const original = { NODE_ENV: process.env.NODE_ENV, AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME };
    process.env.NODE_ENV = 'production';
    process.env.AWS_LAMBDA_FUNCTION_NAME = 'posta-rpc-envelope-fixture';
    try {
      const operation = { operationId: binding.operationId, operationType: 'campaign-revision',
        expectedVersion: '0', previousPosition: '0', previousCommitment: 'a'.repeat(64) };
      const target = deriveOperationalV2AuthorityIdentity(await createOperationalV2AuthorityFixture());
      const request = { protocol: 'POSTA_AUTHORITY_RPC_V2', requestId: binding.operationUuid, identity: target, payload: operation };
      const body = JSON.stringify(request);
      const result = responseResult('UNCERTAIN');
      const reply = { protocol: request.protocol, requestId: request.requestId, identity: target, result,
        requestDigest: createHash('sha256').update(body).digest('hex') };
      assert.throws(() => buildOperationalV2AuthorityRequest({ method: 'reserve', identity: target, payload: operation }), refused);
      assert.throws(() => captureOperationalV2AuthorityRequest('reserve', request), refused);
      assert.throws(() => buildOperationalV2AuthorityResponse('reserve', request, body, result), refused);
      assert.throws(() => captureOperationalV2AuthorityResponse('reserve', request, body, reply), refused);
    } finally {
      for (const [key, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  test('owner revision transport refuses misuse and discards a valid response after V3 scope ends', {
    skip: process.platform !== 'linux' || process.getuid() === 0,
  }, () => {
    const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py', import.meta.url));
    const run = spawnSync('/usr/bin/python3', ['-I', '-B', launcher, process.execPath, '--no-warnings',
      fileURLToPath(import.meta.url), 'grant-rpc-negative'], {
      env: { PATH: process.env.PATH, NODE_ENV: 'test', INVOCATION_ID: randomBytes(16).toString('hex') },
      input: JSON.stringify(selection), timeout: 20000, encoding: 'utf8',
    });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, 'closed\n');
  });
}
