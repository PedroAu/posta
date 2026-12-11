import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import test from 'node:test';
import {
  closeMainReceiptBindingPeerFixture, exchangeMainReceiptBindingPeerFixture, inspectMainReceiptBindingPeerFixture,
  startMainReceiptBindingPeerFixture, takeMainReceiptSupervisorChannelFixture,
} from '../scripts/main-receipt-binding-peer-fixture.mjs';
import {assertReceiptSupervisorSnapshotFixture, receiptSupervisorFixtureProtocol} from '../server/intake/operational-main-receipt-supervisor-fixture.mjs';

const authorityProtocol='POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1';
const winner={bindingSha256:'a'.repeat(64),e2MaterialsSha256:'b'.repeat(64),
  handoverSha256:'c'.repeat(64),mainDev:'1',mainIno:'7'};
const challenge=()=>randomBytes(16).toString('hex');

test('dedicated supervisor Unix wire only observes the authority winner', {skip:process.platform!=='linux'},async t=>{
  const previousEnvironment=process.env;
  process.env={...previousEnvironment,NODE_ENV:'test',POSTA_TEST_SLICE:'1'};
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  t.after(()=>{process.env=previousEnvironment;});

  async function start(name,t){
    const scope={installationId:'fixture',storeId:'main',generationId:'gen',epochId:name};
    const peer=await startMainReceiptBindingPeerFixture(scope);
    t.after(()=>closeMainReceiptBindingPeerFixture(peer));
    const hello={protocol:receiptSupervisorFixtureProtocol,op:'hello',scope,challenge:challenge(),sessionId:challenge()};
    const channel=takeMainReceiptSupervisorChannelFixture(peer);
    return {peer,hello,channel};
  }

  async function elect(peer,scope){
    const result=await exchangeMainReceiptBindingPeerFixture(peer,{
      protocol:authorityProtocol,op:'electBinding',challenge:challenge(),scope,binding:winner,
    });
    assert.equal(result.state,'ELECTED');
    assert.deepEqual(result.winner,winner);
  }

  await t.test('snapshot binds original session, challenge, instance and winner',async t=>{
    const {peer,hello,channel}=await start('happy',t);
    const {instance}=inspectMainReceiptBindingPeerFixture(peer);
    await elect(peer,hello.scope);
    const response=await channel.exchange(hello);
    assertReceiptSupervisorSnapshotFixture(response,hello,instance,winner);
    assert.deepEqual(response.profile,{schemaVersion:'0019',possibleKind:'campaign-revision',
      queryOnly:true,snapshotOnly:true,scopeAvailable:false});
    for(const mismatch of [
      {...response,winner:{...response.winner,mainIno:'8'}},
      {...response,challenge:challenge()},
      {...response,sessionId:challenge()},
      {...response,instance:'9'.repeat(64)},
      {...response,profile:{...response.profile,scopeAvailable:true}},
      {...response,scopeId:'9'.repeat(64)},
    ])assert.throws(()=>assertReceiptSupervisorSnapshotFixture(mismatch,hello,instance,winner));
    await assert.rejects(channel.exchange(hello));
  });

  const invalid=[
    ...['V1','V2','V3','V4'].map(version=>[version,{protocol:`POSTA_SUPERVISOR_OPERATION_SCOPE_${version}`}]),
    ['begin',{op:'begin'}],['proposal',{winner}],
  ];
  for(const [name,change] of invalid){
    await t.test(`refuses ${name} on the supervisor wire`,async t=>{
      const {peer,hello,channel}=await start(name,t);
      await elect(peer,hello.scope);
      await assert.rejects(channel.exchange({...hello,...change}),{
        message:'Processo autoritativo da fixture 0019 indisponível.',
      });
      assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
    });
  }

  await t.test('refuses a well-formed but different scope',async t=>{
    const {peer,hello,channel}=await start('wrong-scope',t);
    await elect(peer,hello.scope);
    await assert.rejects(channel.exchange({...hello,scope:{...hello.scope,epochId:'wrong'}}),{
      message:'Processo autoritativo da fixture 0019 indisponível.',
    });
    assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
  });

  await t.test('absence and authority loss yield no snapshot',async t=>{
    const absent=await start('absent',t);
    await assert.rejects(absent.channel.exchange(absent.hello));
    const lost=await start('lost',t);
    await elect(lost.peer,lost.hello.scope);
    process.kill(inspectMainReceiptBindingPeerFixture(lost.peer).authorityPid,'SIGKILL');
    await assert.rejects(lost.channel.exchange(lost.hello),{
      message:'Processo autoritativo da fixture 0019 indisponível.',
    });
    assert.throws(()=>inspectMainReceiptBindingPeerFixture(lost.peer));
  });
});
