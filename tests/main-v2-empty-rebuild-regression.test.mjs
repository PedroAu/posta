import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalRowV2, createRowMultisetV2, summarizeRowMultisetV2, proveRowMultisetV2, verifyRowMultisetV2, closeRowMultisetV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';

test('synchronous rebuild preserves root, proof and fence checks', () => {
 const key=Buffer.alloc(32,7), namespace='capacity-proof'; let fences=0;
 const rows=['alpha','beta','alpha','😀'].map(value=>canonicalRowV2([{type:'text',value:Buffer.from(value)}]));
 const options={integrityKey:key,namespace,assertFence:()=>{fences++;return true;}};
 const tree=createRowMultisetV2({...options,rows});
 try {
  assert.deepEqual({root:tree.root,count:tree.count,distinct:tree.distinct}, {root:'e1e7908c0f81ad59354176b2b80987f2ecd3d843c7275b9d338486fe224f98b7',count:4,distinct:3});
  assert.ok(fences>=9);
  for(const row of [rows[0],canonicalRowV2([{type:'text',value:Buffer.from('missing')}])]) {
   const proof=proveRowMultisetV2(tree,row);
   assert.equal(verifyRowMultisetV2({...options,root:tree.root,count:tree.count,canonicalRow:row,proof}),true);
   assert.equal(verifyRowMultisetV2({...options,root:'0'.repeat(64),count:tree.count,canonicalRow:row,proof}),false);
  }
 } finally { closeRowMultisetV2(tree); }
 assert.throws(()=>createRowMultisetV2({...options,rows,assertFence:()=>false}));
});

test('audit summary matches independent proof trees across key order, UTF-8, binary and duplicate counts', () => {
  for (const n of [0, 1, 2, 7, 31, 129]) {
    const rows = Array.from({length: n}, (_, i) => Buffer.from([i, 0, 255, 240]));
    if (n) rows.push(...Array(105).fill(rows[0]));
    const config = {integrityKey: Buffer.alloc(32, n), namespace: 'á📬'.repeat(n + 1), assertFence: () => true};
    const oracle = createRowMultisetV2({...config, rows});
    try {
      const summary = summarizeRowMultisetV2({...config, rows: [...rows].reverse()});
      assert.deepEqual(summary, oracle);
      assert.ok(Object.isFrozen(summary));
      assert.throws(() => proveRowMultisetV2(summary, Buffer.from('missing')));
      assert.deepEqual(config.integrityKey, Buffer.alloc(32, n));
      if (n) assert.deepEqual(rows[0], Buffer.from([0, 0, 255, 240]));
    } finally { closeRowMultisetV2(oracle); }
  }
});

test('audit counts every sparse prefix, enforces size bounds and refuses a lost fence', () => {
  const options = {integrityKey: Buffer.alloc(32, 4), namespace: 'size', assertFence: () => true};
  const rows = [Buffer.from('ab'), Buffer.from('ab')];
  const exact = {...options, rows, maxRows: 2, maxBytes: 4, maxNodes: 257};
  assert.equal(summarizeRowMultisetV2(exact).count, 2);
  assert.equal(summarizeRowMultisetV2({...options, rows: [], maxNodes: 0}).count, 0);
  for (const patch of [{maxRows: 1}, {maxBytes: 3}, {maxNodes: 256}, {rows: ['ab']},
    {assertFence: async () => true}]) assert.throws(() => summarizeRowMultisetV2({...exact, ...patch}));
  for (let failAt = 1; failAt <= 5; failAt++) {
    let calls = 0;
    assert.throws(() => summarizeRowMultisetV2({...exact, assertFence: () => ++calls !== failAt}));
  }
  const two = [Buffer.from('a'), Buffer.from('b')];
  const oracle = createRowMultisetV2({...options, rows: two});
  try {
    const [left, right] = two.map(row => BigInt('0x' + proveRowMultisetV2(oracle, row).key));
    const maxNodes = 257 + (left ^ right).toString(2).length;
    assert.deepEqual(summarizeRowMultisetV2({...options, rows: two, maxNodes}), oracle);
    assert.throws(() => summarizeRowMultisetV2({...options, rows: two, maxNodes: maxNodes - 1}));
  } finally { closeRowMultisetV2(oracle); }
});
