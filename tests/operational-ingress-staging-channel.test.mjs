import assert from 'node:assert/strict';
import test from 'node:test';
import { encodeOperationalIngressFrame as encode, decodeOperationalIngressFrame as decode,
  OPERATIONAL_INGRESS_FD, OPERATIONAL_INGRESS_PROTOCOL,
  createOperationalIngressStagingFixture, loadOperationalClosedIngressCoordinatorChannel,
  takeOperationalIngressStagedBody, finishOperationalIngressStagingClosed } from '../server/intake/operational-ingress-staging-channel.mjs';

test('dedicated ingress canonical wire preserves bytes and rejects duplicate or extra framing', () => {
  const frame = { protocol: OPERATIONAL_INGRESS_PROTOCOL, op: 'begin', requestId: 'a'.repeat(32), kind: 'sns', totalBytes: 2097152, digest: 'b'.repeat(64) };
  const raw = encode(frame);
  assert.deepEqual(decode(raw), JSON.parse(raw));
  for (const altered of [raw.subarray(0,-1), Buffer.concat([raw, raw]), Buffer.concat([Buffer.from(' '), raw]), Buffer.from(raw.toString().replace('"kind":', '"kind":"unsubscribe","kind":'))]) assert.throws(() => decode(altered));
  assert.throws(() => encode({ data: 'a'.repeat(24576) }));
  assert.equal(OPERATIONAL_INGRESS_FD, 32);
});
test('plain objects never become a staged body or configured production channel', async () => {
  assert.throws(() => takeOperationalIngressStagedBody({}, {}));
  await assert.rejects(finishOperationalIngressStagingClosed({}, {}));
  assert.throws(() => loadOperationalClosedIngressCoordinatorChannel());
  const previous = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    assert.throws(() => createOperationalIngressStagingFixture(32, 'coordinator'));
  } finally { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; }
});
