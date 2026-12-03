import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createOperationalIngressStagingFixture as create, readOperationalIngressStaging as read,
  takeOperationalIngressStagedBody as take, finishOperationalIngressStagingClosed as finish,
  submitOperationalIngressStaging as submit, closeOperationalIngressChannel as close } from '../../server/intake/operational-ingress-staging-channel.mjs';
if (process.env.NODE_ENV !== 'test' || !['coordinator','receiver','negative'].includes(process.argv[2])) throw new Error('fixture unavailable');
const role = process.argv[2];
const channel = create(32, role === 'receiver' ? 'receiver' : 'coordinator');
let count = 0;
try {
  if (role === 'receiver') {
    for (const [kind, body] of [['unsubscribe', Buffer.from('synthetic-token')], ['sns', Buffer.alloc(2097152, 123)]]) {
      const result = await submit(channel, kind, body);
      assert.deepEqual(result, { staged: true, httpStatus: 503, ack: false, deletePermitted: false, send: false });
      count++;
    }
  } else if (role === 'coordinator') {
    for (const [kind, size] of [['unsubscribe', 15], ['sns', 2097152]]) {
      const stage = await read(channel);
      assert.deepEqual(Object.keys(stage), []);
      assert.throws(() => take(channel, {}));
      const received = take(channel, stage);
      assert.equal(received.kind, kind); assert.equal(received.body.length, size);
      const expected = kind === 'sns' ? Buffer.alloc(size,123) : Buffer.from('synthetic-token');
      assert.equal(createHash('sha256').update(received.body).digest('hex'), createHash('sha256').update(expected).digest('hex'));
      assert.throws(() => take(channel, stage));
      await finish(channel, stage);
      assert.equal(received.body.every(value => value === 0), true);
      count++;
    }
  } else {
    await assert.rejects(read(channel));
    count++;
  }
  process.stdout.write(JSON.stringify({ role, count, ack: false, send: false })+'\n');
} finally { close(channel); }
