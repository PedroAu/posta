import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync,closeSync,constants,mkdtempSync,openSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  closeMainReceiptBindingPeerFixture,exchangeMainReceiptBindingPeerFixture,inspectMainReceiptBindingPeerFixture,
  startMainReceiptBindingPeerFixture,startMainReceiptOperationAuthorityFixture,takeMainReceiptSupervisorChannelFixture,
} from '../scripts/main-receipt-binding-peer-fixture.mjs';

const bindingProtocol='POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1';
const operationProtocol='POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_AUTHORITY_V1';
const bootstrapProtocol='POSTA_MAIN_RECEIPT_FIXTURE_OPERATION_BOOTSTRAP_V1';
const binding={bindingSha256:'a'.repeat(64),e2MaterialsSha256:'b'.repeat(64),handoverSha256:'c'.repeat(64),
  mainDev:'1',mainIno:'9'};
const successor={position:'1',version:'44',commitment:'d'.repeat(64),snapshot:'e'.repeat(64)};
const unavailable={message:'Processo autoritativo da fixture 0019 indisponível.'};
const nonce=()=>randomBytes(16).toString('hex');
const sorted=value=>value!==null&&typeof value==='object'?
  Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])])):value;
const canonical=value=>JSON.stringify(sorted(value))+'\n';
const scopeFor=epochId=>({installationId:'fixture',storeId:'main',generationId:'generation',epochId});
const launcher=()=>{
  const stat=readFileSync('/proc/self/stat','ascii');
  return {pid:process.pid,startTime:stat.slice(stat.lastIndexOf(')')+2).split(' ')[19],
    bootId:readFileSync('/proc/sys/kernel/random/boot_id','ascii').trim()};
};
const boot=scope=>({protocol:bootstrapProtocol,launcher:launcher(),scope,instance:randomBytes(32).toString('hex'),
  profileSha256:'f'.repeat(64),binding,predecessor:{position:'0',version:'42',commitment:'1'.repeat(64),snapshot:'2'.repeat(64)},
  seed:{operationId:'11111111-2222-4333-8444-555555555555',authorityId:'3'.repeat(64),action:'review',requestDigest:'4'.repeat(64)}});

function bootstrapPath(t,profile){
  const root=mkdtempSync(join(tmpdir(),'posta-operation-fixture-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'operation-bootstrap.json');
  writeFileSync(path,canonical(profile),{flag:'wx',mode:0o400});
  return path;
}

async function openPeer(scope,path){
  const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try{return await startMainReceiptOperationAuthorityFixture(scope,fd);}
  finally{closeSync(fd);}
}

async function start(t,epoch){
  const scope=scopeFor(epoch),profile=boot(scope);
  const path=bootstrapPath(t,profile);
  const peer=await openPeer(scope,path);
  t.after(()=>closeMainReceiptBindingPeerFixture(peer));
  const identity=inspectMainReceiptBindingPeerFixture(peer);
  assert.equal(identity.instance,profile.instance);
  assert.equal(identity.operationEnabled,true);
  assert.throws(()=>takeMainReceiptSupervisorChannelFixture(peer));
  const {protocol:_bootstrap,launcher:_launcher,...operation}=profile;
  return {peer,path,scope,operation};
}

const bind=(fixture,op,fields={})=>exchangeMainReceiptBindingPeerFixture(fixture.peer,{
  protocol:bindingProtocol,op,challenge:nonce(),scope:fixture.scope,...fields,
});
const call=(fixture,op,fields={})=>exchangeMainReceiptBindingPeerFixture(fixture.peer,{
  protocol:operationProtocol,op,challenge:nonce(),...fixture.operation,...fields,
});
async function elect(fixture){
  const result=await bind(fixture,'electBinding',{binding:fixture.operation.binding});
  assert.deepEqual(result,{protocol:bindingProtocol,op:'electBinding',challenge:result.challenge,
    scope:fixture.scope,transport:'RESPONSE_RECEIVED',state:'ELECTED',winner:fixture.operation.binding});
}

function observed(fixture,result,op,state,head=null){
  assert.match(result.challenge,/^[0-9a-f]{32}$/);
  assert.deepEqual(result,{protocol:operationProtocol,op,challenge:result.challenge,...fixture.operation,
    state,successor:head,transport:'RESPONSE_RECEIVED',simulatorOnly:true,sqliteCommitVerified:false});
}

test('one prebooted review in the external fixture CAS', {skip:process.platform!=='linux'},async t=>{
  const saved=process.env;
  process.env={...saved,NODE_ENV:'test',POSTA_TEST_SLICE:'1'};
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  t.after(()=>{process.env=saved;});

  await t.test('alive read-only observation handles replies lost after processing',async t=>{
    const fixture=await start(t,'response-loss');
    await elect(fixture);
    const initial=await call(fixture,'observeOperation');
    observed(fixture,initial,'observeOperation','ABSENT');
    // The bridge delivered the actual reply. The synthetic caller discards it
    // after processing to model a lost application response without EOF.
    await assert.rejects(async()=>{
      await call(fixture,'reserveOperation');
      throw new Error('lost application reply');
    },/lost application reply/);
    const prepared=await call(fixture,'observeOperation');
    observed(fixture,prepared,'observeOperation','PREPARED');
    assert.notEqual(prepared.challenge,initial.challenge);
    observed(fixture,await call(fixture,'reserveOperation'),'reserveOperation','PREPARED');
    await assert.rejects(async()=>{
      await call(fixture,'confirmOperation',{successor});
      throw new Error('lost application reply');
    },/lost application reply/);
    observed(fixture,await call(fixture,'observeOperation'),'observeOperation','CONFIRMED',successor);
    observed(fixture,await call(fixture,'confirmOperation',{successor}),'confirmOperation','CONFIRMED',successor);
    observed(fixture,await call(fixture,'reserveOperation'),'reserveOperation','CONFIRMED',successor);
    assert.deepEqual((await bind(fixture,'observeBinding')).winner,binding);
  });

  const invalid=[
    ['uuid',op=>({op:'reserveOperation',seed:{...op.seed,operationId:'11111111-2222-4333-8444-555555555556'}})],
    ['authority-id',op=>({seed:{...op.seed,authorityId:'9'.repeat(64)}})],
    ['digest',op=>({seed:{...op.seed,requestDigest:'9'.repeat(64)}})],
    ['approval',op=>({seed:{...op.seed,action:'approve'}})],
    ['head',op=>({predecessor:{...op.predecessor,commitment:'9'.repeat(64)}})],
    ['scope',op=>({scope:{...op.scope,generationId:'wrong'}})],
    ['e2',op=>({binding:{...op.binding,e2MaterialsSha256:'9'.repeat(64)}})],
    ['instance',()=>({instance:'9'.repeat(64)})],
    ['profile',()=>({profileSha256:'9'.repeat(64)})],
    ['nonce',()=>({challenge:'bad'})],
    ['begin',()=>({op:'begin'})],
    ['approve',()=>({op:'approve'})],
  ];
  for(const [name,alter] of invalid){
    await t.test(`refuses changed ${name} after an exact prepared operation`,async t=>{
      const fixture=await start(t,name);
      await elect(fixture);
      observed(fixture,await call(fixture,'reserveOperation'),'reserveOperation','PREPARED');
      await assert.rejects(call(fixture,'observeOperation',alter(fixture.operation)),unavailable);
      assert.throws(()=>inspectMainReceiptBindingPeerFixture(fixture.peer),unavailable);
    });
  }

  await t.test('binding election precedes operations and cannot elect a different first binding',async t=>{
    const absent=await start(t,'not-elected');
    await assert.rejects(call(absent,'reserveOperation'),unavailable);
    const wrong=await start(t,'wrong-election');
    await assert.rejects(bind(wrong,'electBinding',{binding:{...binding,mainIno:'10'}}),unavailable);
  });

  await t.test('confirmation requires preparation, exact successor and a fresh challenge',async t=>{
    const premature=await start(t,'premature');
    await elect(premature);
    await assert.rejects(call(premature,'confirmOperation',{successor}),unavailable);
    for(const [epoch,head] of [['bad-position',{...successor,position:'2'}],['bad-version',{...successor,version:'43'}]]){
      const fixture=await start(t,epoch);
      await elect(fixture);
      await call(fixture,'reserveOperation');
      await assert.rejects(call(fixture,'confirmOperation',{successor:head}),unavailable);
    }
    const changed=await start(t,'second-successor');
    await elect(changed);
    await call(changed,'reserveOperation');
    await call(changed,'confirmOperation',{successor});
    await assert.rejects(call(changed,'confirmOperation',{successor:{...successor,snapshot:'9'.repeat(64)}}),unavailable);
    const replay=await start(t,'nonce-replay');
    await elect(replay);
    const challenge=nonce();
    await call(replay,'observeOperation',{challenge});
    await assert.rejects(call(replay,'reserveOperation',{challenge}),unavailable);
  });

  await t.test('requires a protected startup profile and leaves ordinary election unchanged',async t=>{
    const scope=scopeFor('readonly-bootstrap'),profile=boot(scope);
    const path=bootstrapPath(t,profile);
    chmodSync(path,0o600);
    const fd=openSync(path,constants.O_RDWR|constants.O_NOFOLLOW);
    try{
      chmodSync(path,0o400);
      await assert.rejects(startMainReceiptOperationAuthorityFixture(scope,fd),unavailable);
    }finally{closeSync(fd);}
    const legacyScope=scopeFor('legacy'),legacy=await startMainReceiptBindingPeerFixture(legacyScope);
    t.after(()=>closeMainReceiptBindingPeerFixture(legacy));
    assert.equal(inspectMainReceiptBindingPeerFixture(legacy).operationEnabled,undefined);
    const {protocol:_bootstrap,launcher:_launcher,...operation}=profile;
    const fixture={peer:legacy,scope:legacyScope,operation:{
      ...operation,scope:legacyScope,binding,instance:inspectMainReceiptBindingPeerFixture(legacy).instance,
    }};
    await elect(fixture);
    await assert.rejects(call(fixture,'observeOperation'),unavailable);
  });

  await t.test('authority loss leaves the operation indeterminate and no bootstrap remint',async t=>{
    const fixture=await start(t,'death');
    await elect(fixture);
    observed(fixture,await call(fixture,'reserveOperation'),'reserveOperation','PREPARED');
    process.kill(inspectMainReceiptBindingPeerFixture(fixture.peer).authorityPid,'SIGKILL');
    await assert.rejects(call(fixture,'observeOperation'),unavailable);
    await assert.rejects(openPeer(fixture.scope,fixture.path),unavailable);
    const child=spawnSync(process.execPath,['--input-type=module','-e',`
      import {openSync, closeSync} from 'node:fs';
      import {startMainReceiptOperationAuthorityFixture,closeMainReceiptBindingPeerFixture} from './scripts/main-receipt-binding-peer-fixture.mjs';
      const fd=openSync(process.argv[1],'r');
      try { const peer=await startMainReceiptOperationAuthorityFixture(JSON.parse(process.argv[2]),fd); closeMainReceiptBindingPeerFixture(peer); process.exitCode=1; }
      catch(error) { if(error.message!=='Processo autoritativo da fixture 0019 indisponível.')throw error; }
      finally { closeSync(fd); }
    `,fixture.path,JSON.stringify(fixture.scope)],{encoding:'utf8',timeout:10000});
    assert.equal(child.status,0,child.stderr);
  });
});
