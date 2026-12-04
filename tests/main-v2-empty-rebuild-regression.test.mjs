import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalRowV2, createRowMultisetV2, proveRowMultisetV2, verifyRowMultisetV2, closeRowMultisetV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';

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
