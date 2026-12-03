import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {installOrderedIndexSchemaV2,openOrderedIndexV2,initializeOrderedIndexV2,applyOrderedIndexChangesV2,auditOrderedIndexV2,snapshotOrderedIndexV2,encodeOrderedTextTupleV2,pageOrderedIndexV2,verifyOrderedIndexPageV2,closeOrderedIndexV2} from '../server/intake/ordered-index-v2.mjs';
const config={integrityKey:Buffer.alloc(32,19),namespace:'qa-namespace',indexId:'qa_index',assertFence:()=>true,maxEntries:1000};
function fixture(){const db=new DatabaseSync(':memory:');db.exec('BEGIN');installOrderedIndexSchemaV2({db,assertFence:()=>true});const index=openOrderedIndexV2({...config,db});return{db,index,root:initializeOrderedIndexV2(index)};}
const entry=(a,b)=>{const row=Buffer.from(JSON.stringify([a,b]));return{kind:'insert',key:encodeOrderedTextTupleV2([a,b]),primaryKey:createHash('sha256').update(row).digest('hex'),row};};
const verify=(f,query,page)=>verifyOrderedIndexPageV2({...config,expected:f.root,query,page});
function close(f){closeOrderedIndexV2(f.index);f.db.close();}

test('QA range pagination matches binary oracle over Unicode, NUL and prefix boundaries at every small page size',()=>{
 const f=fixture();try{
  const prefixes=['','t','t\0','t\0x','t2','é','e\u0301','😀'];
  const suffixes=['','\0','a','a\0','a\0b','ab','é','e\u0301','😀'];
  const rows=prefixes.flatMap(a=>suffixes.map(b=>entry(a,b)));
  f.root=applyOrderedIndexChangesV2(f.index,f.root,[...rows].reverse());
  for(const prefix of [...prefixes,'missing'])for(const limit of [1,2,3,7,256]){
   const query={prefix:encodeOrderedTextTupleV2([prefix]),limit,queryContext:JSON.stringify([prefix])};
   const actual=[];let cursor;
   do{const request={...query,cursor};const page=pageOrderedIndexV2(f.index,f.root,request);assert.equal(verify(f,request,page),true);actual.push(...page.entries.map(x=>x.key));cursor=page.next;}while(cursor);
   const expected=rows.filter(x=>JSON.parse(x.row.toString())[0]===prefix).sort((a,b)=>Buffer.compare(Buffer.from(JSON.parse(a.row.toString())[1]),Buffer.from(JSON.parse(b.row.toString())[1]))).map(x=>x.key);
   assert.deepEqual(actual,expected,JSON.stringify({prefix,limit}));
  }
 }finally{close(f);}
});

test('QA authenticated root cannot be pruned as an in-range empty result and successor witness cannot disappear',()=>{
 const f=fixture();try{
  f.root=applyOrderedIndexChangesV2(f.index,f.root,Array.from({length:20},(_,i)=>entry('t',String(i).padStart(3,'0'))));
  const query={prefix:encodeOrderedTextTupleV2(['t']),limit:3,queryContext:'tenant:t'};
  const page=pageOrderedIndexV2(f.index,f.root,query);
  const raw=JSON.parse(f.db.prepare('SELECT root_ref FROM posta_main_v2_index_roots').get().root_ref);
  const ref=Object.fromEntries(['key','hash','min','max','count'].map((k,i)=>[k,raw[i]]));
  assert.equal(verify(f,query,{...page,entries:[],next:null,proof:{kind:'pruned',ref}}),false);
  const changed=structuredClone(page);changed.entries.splice(1,1);changed.next=null;
  assert.equal(verify(f,query,changed),false);
  const missing=structuredClone(page);missing.proof.left=null;
  assert.equal(verify(f,query,missing),false);
 }finally{close(f);}
});

test('QA duplicate insertion and invalid deletion rollback all preceding changes; stale root is refused after successful mutation',()=>{
 const f=fixture();try{
  const rows=[entry('t','a'),entry('t','b')];f.root=applyOrderedIndexChangesV2(f.index,f.root,rows);
  for(const changes of [[entry('t','c'),rows[0]],[entry('t','c'),{...entry('t','missing'),kind:'delete'}],[{...rows[0],kind:'delete',row:Buffer.from('wrong')}]] ){
   assert.throws(()=>applyOrderedIndexChangesV2(f.index,f.root,changes));assert.deepEqual(snapshotOrderedIndexV2(f.index),f.root);assert.equal(auditOrderedIndexV2(f.index,f.root),true);
  }
  const before=f.root;f.root=applyOrderedIndexChangesV2(f.index,f.root,[entry('t','c')]);
  assert.throws(()=>pageOrderedIndexV2(f.index,before,{prefix:encodeOrderedTextTupleV2(['t']),queryContext:'t',limit:1}));
 }finally{close(f);}
});

test('QA cursor is rejected under changed query, namespace or index and primary substitution is detected',()=>{
 const f=fixture();try{
  f.root=applyOrderedIndexChangesV2(f.index,f.root,[entry('t','a'),entry('t','b'),entry('u','a')]);
  const q={prefix:encodeOrderedTextTupleV2(['t']),limit:1,queryContext:'tenant:t'};const p=pageOrderedIndexV2(f.index,f.root,q);
  for(const change of [{queryContext:'tenant:u'},{limit:2},{prefix:encodeOrderedTextTupleV2(['u'])},{upperExclusive:encodeOrderedTextTupleV2(['t','b'])}])assert.throws(()=>pageOrderedIndexV2(f.index,f.root,{...q,...change,cursor:p.next}));
  assert.equal(verifyOrderedIndexPageV2({...config,namespace:'different',expected:f.root,query:q,page:p}),false);
  assert.equal(verifyOrderedIndexPageV2({...config,indexId:'different',expected:f.root,query:q,page:p}),false);
  const key=p.entries[0].key;
  f.db.prepare("UPDATE posta_main_v2_index_nodes SET primary_key=? WHERE entry_key=?").run('0'.repeat(64),key);
  assert.throws(()=>pageOrderedIndexV2(f.index,f.root,q));
 }finally{close(f);}
});
