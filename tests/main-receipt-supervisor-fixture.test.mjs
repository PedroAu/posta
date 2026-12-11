import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {
  chmodSync,closeSync,constants,fstatSync,linkSync,mkdtempSync,mkdirSync,openSync,readFileSync,renameSync,rmSync,
  symlinkSync,writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {
  closeMainReceiptBindingPeerFixture, exchangeMainReceiptBindingPeerFixture, inspectMainReceiptBindingPeerFixture,
  startMainReceiptBindingPeerFixture, takeMainReceiptSupervisorChannelFixture,
} from '../scripts/main-receipt-binding-peer-fixture.mjs';
import {
  assertReceiptSupervisorSnapshotFixture, receiptSupervisorFixtureProtocol, receiptSupervisorReviewFixtureProtocol,
  receiptSupervisorReviewWriteFixtureProtocol,
} from '../server/intake/operational-main-receipt-supervisor-fixture.mjs';

const authorityProtocol='POSTA_MAIN_RECEIPT_FIXTURE_BINDING_ELECTION_V1';
const winnerTemplate={e2MaterialsSha256:'b'.repeat(64),
  handoverSha256:'c'.repeat(64),mainDev:'1',mainIno:'7'};
const challenge=()=>randomBytes(16).toString('hex');
const profileSha256='d'.repeat(64);
const sha=value=>createHash('sha256').update(value).digest('hex');
const document=value=>JSON.stringify(value)+'\n';
const pin=fd=>{
  const stat=fstatSync(fd,{bigint:true});
  return Object.fromEntries(['dev','ino','mode','uid','gid','nlink'].map(key=>[key,String(stat[key])]));
};
const flock=(fd,op)=>spawnSync('python3',['-c',`import fcntl; fcntl.flock(3,fcntl.LOCK_${op})`],
  {stdio:['ignore','ignore','inherit',fd]}).status;

function localFixture(t,lock=true){
  const root=mkdtempSync(join(tmpdir(),'receipt-supervisor-')),directory=join(root,'main.activation');
  mkdirSync(directory,{mode:0o700});
  const path=join(directory,'lease'),leaseFd=openSync(path,constants.O_CREAT|constants.O_EXCL|constants.O_RDWR,0o600);
  t.after(()=>{closeSync(leaseFd);rmSync(root,{recursive:true,force:true});});
  if(lock)assert.equal(flock(leaseFd,'EX'),0);
  return {root,directory,path,leaseFd};
}

async function startPinned(scope,fixture){
  const {directory,leaseFd}=fixture,activationDirectoryFd=openSync(directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
  try{return await startMainReceiptBindingPeerFixture(scope,{activationDirectoryFd,leaseFd,profileSha256});}
  finally{closeSync(activationDirectoryFd);}
}

function writeChain(fixture,instance){
  const {directory,path,leaseFd}=fixture;
  const main={dev:winnerTemplate.mainDev,ino:winnerTemplate.mainIno,mode:String(0o100600),
    uid:String(process.getuid()),gid:String(process.getgid()),nlink:'1'};
  const shared={bindingInstance:instance,profileSha256,e2MaterialsSha256:winnerTemplate.e2MaterialsSha256,
    handoverSha256:winnerTemplate.handoverSha256,mac:'f'.repeat(64)};
  const intent=document({protocol:'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_INTENT_V2',
    lease:{path,...pin(leaseFd)},genesisPin:{...main,mode:String(0o100444)},
    backupPin:{},externalPin:{},genesis:{},...shared});
  const terminal=document({protocol:'POSTA_MAIN_RECEIPT_FIXTURE_ACTIVATION_TERMINAL_V2',
    intentSha256:sha(intent),main,...shared});
  const intentPath=join(directory,'activate-intent.json'),terminalPath=join(directory,'activate-terminal.json');
  writeFileSync(intentPath,intent,{flag:'wx',mode:0o400});
  writeFileSync(terminalPath,terminal,{flag:'wx',mode:0o400});
  return {intentPath,terminalPath,binding:{...winnerTemplate,bindingSha256:sha(terminal)}};
}


test('dedicated supervisor Unix wire only observes the authority winner', {skip:process.platform!=='linux'},async t=>{
  const previousEnvironment=process.env;
  process.env={...previousEnvironment,NODE_ENV:'test',POSTA_TEST_SLICE:'1'};
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  t.after(()=>{process.env=previousEnvironment;});

  async function start(name,t){
    const scope={installationId:'fixture',storeId:'main',generationId:'gen',epochId:name};
    const fixture=localFixture(t);
    const peer=await startPinned(scope,fixture);
    t.after(()=>closeMainReceiptBindingPeerFixture(peer));
    const chain=writeChain(fixture,inspectMainReceiptBindingPeerFixture(peer).instance);
    const hello={protocol:receiptSupervisorFixtureProtocol,op:'hello',scope,challenge:challenge(),sessionId:challenge()};
    const channel=takeMainReceiptSupervisorChannelFixture(peer);
    return {peer,hello,channel,...fixture,...chain};
  }

  async function elect(peer,scope,binding){
    const result=await exchangeMainReceiptBindingPeerFixture(peer,{
      protocol:authorityProtocol,op:'electBinding',challenge:challenge(),scope,binding,
    });
    assert.equal(result.state,'ELECTED');
    assert.deepEqual(result.winner,binding);
  }

  await t.test('snapshot binds original session, challenge, instance and winner',async t=>{
    const {peer,hello,channel,binding}=await start('happy',t);
    const {instance}=inspectMainReceiptBindingPeerFixture(peer);
    await elect(peer,hello.scope,binding);
    const response=await channel.exchange(hello);
    assertReceiptSupervisorSnapshotFixture(response,hello,instance,binding);
    assert.deepEqual(response.profile,{schemaVersion:'0019',possibleKind:'campaign-revision',
      queryOnly:true,snapshotOnly:true,scopeAvailable:false,leaseObserved:true});
    for(const mismatch of [
      {...response,winner:{...response.winner,mainIno:'8'}},
      {...response,challenge:challenge()},
      {...response,sessionId:challenge()},
      {...response,instance:'9'.repeat(64)},
      {...response,profile:{...response.profile,scopeAvailable:true}},
      {...response,scopeId:'9'.repeat(64)},
      {...response,profile:{...response.profile,leaseObserved:false}},
    ])assert.throws(()=>assertReceiptSupervisorSnapshotFixture(mismatch,hello,instance,binding));
    await assert.rejects(channel.exchange(hello));
  });

  await t.test('raw C2 facet cannot send a review request or evaluate request accessors',async t=>{
    for(const accessor of [false,true]){
      const {peer,hello,channel,binding}=await start(`raw-review-${accessor}`,t);
      await elect(peer,hello.scope,binding);
      assert.deepEqual(Object.keys(channel).sort(),['assertLive','close','exchange']);
      const request={...hello,protocol:receiptSupervisorReviewFixtureProtocol,op:'beginReview'};
      let reads=0;
      if(accessor)Object.defineProperty(request,'op',{enumerable:true,get(){
        reads++;
        return reads===1?'hello':'beginReview';
      }});
      await assert.rejects(channel.exchange(request),{message:'Processo autoritativo da fixture 0019 indisponível.'});
      assert.equal(reads,0);
    }
  });

  await t.test('raw C2 facet refuses the separate write-mode review protocol',async t=>{
    const {peer,hello,channel,binding}=await start('raw-review-write',t);
    await elect(peer,hello.scope,binding);
    const request={...hello,protocol:receiptSupervisorReviewWriteFixtureProtocol,op:'beginReviewWrite'};
    await assert.rejects(channel.exchange(request),{message:'Processo autoritativo da fixture 0019 indisponível.'});
  });

  await t.test('raw C2 facet refuses the write confirmation and observation commands',async t=>{
    for(const op of ['confirmCommittedReview','observeCommittedReview']){
      const {peer,hello,channel,binding}=await start(op,t);
      await elect(peer,hello.scope,binding);
      const request={...hello,op,protocol:receiptSupervisorReviewWriteFixtureProtocol,grantId:'a'.repeat(64)};
      await assert.rejects(channel.exchange(request),{message:'Processo autoritativo da fixture 0019 indisponível.'});
    }
  });

  const invalid=[
    ...['V1','V2','V3','V4'].map(version=>[version,{protocol:`POSTA_SUPERVISOR_OPERATION_SCOPE_${version}`}]),
    ['begin',{op:'begin'}],['proposal',{winner:winnerTemplate}],
    ['C1',{protocol:'POSTA_MAIN_RECEIPT_FIXTURE_SUPERVISOR_FD6_V1'}],
  ];
  for(const [name,change] of invalid){
    await t.test(`refuses ${name} on the supervisor wire`,async t=>{
      const {peer,hello,channel,binding}=await start(name,t);
      await elect(peer,hello.scope,binding);
      await assert.rejects(channel.exchange({...hello,...change}),{
        message:'Processo autoritativo da fixture 0019 indisponível.',
      });
      assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
    });
  }

  await t.test('refuses a well-formed but different scope',async t=>{
    const {peer,hello,channel,binding}=await start('wrong-scope',t);
    await elect(peer,hello.scope,binding);
    await assert.rejects(channel.exchange({...hello,scope:{...hello.scope,epochId:'wrong'}}),{
      message:'Processo autoritativo da fixture 0019 indisponível.',
    });
    assert.throws(()=>inspectMainReceiptBindingPeerFixture(peer));
  });

  const mutations=[
    ['lost-lock',fixture=>assert.equal(flock(fixture.leaseFd,'UN'),0)],
    ['intent-hash',fixture=>{
      const body=JSON.parse(readFileSync(fixture.intentPath));
      chmodSync(fixture.intentPath,0o600);
      writeFileSync(fixture.intentPath,document({...body,mac:'9'.repeat(64)}));
      chmodSync(fixture.intentPath,0o400);
    }],
    ['terminal-hash',fixture=>{
      const body=JSON.parse(readFileSync(fixture.terminalPath));
      chmodSync(fixture.terminalPath,0o600);
      writeFileSync(fixture.terminalPath,document({...body,mac:'9'.repeat(64)}));
      chmodSync(fixture.terminalPath,0o400);
    }],
    ['symlink',fixture=>{
      const original=join(fixture.root,'intent-copy');
      renameSync(fixture.intentPath,original);
      symlinkSync(original,fixture.intentPath);
    }],
    ['hardlink',fixture=>linkSync(fixture.terminalPath,join(fixture.root,'extra-link'))],
    ['directory',fixture=>renameSync(fixture.directory,join(fixture.root,'other.activation'))],
    ['lease-inode',fixture=>{
      renameSync(fixture.path,join(fixture.root,'old-lease'));
      writeFileSync(fixture.path,'',{flag:'wx',mode:0o600});
    }],
  ];
  for(const [name,mutate] of mutations){
    await t.test(`refuses ${name} despite an elected winner`,async t=>{
      const fixture=await start(name,t);
      await elect(fixture.peer,fixture.hello.scope,fixture.binding);
      mutate(fixture);
      await assert.rejects(fixture.channel.exchange(fixture.hello),{
        message:'Processo autoritativo da fixture 0019 indisponível.',
      });
    });
  }

  await t.test('lock on a different open description does not satisfy the Node lease slot',async t=>{
    const fixture=localFixture(t,false);
    const child=spawn('python3',['-c',
      'import fcntl,sys; f=open(sys.argv[1],"r+"); fcntl.flock(f,fcntl.LOCK_EX); print("held",flush=True); sys.stdin.buffer.read()',
      fixture.path],{stdio:['pipe','pipe','inherit']});
    t.after(()=>child.stdin.end());
    assert.equal(String((await once(child.stdout,'data'))[0]).trim(),'held');
    const scope={installationId:'fixture',storeId:'main',generationId:'gen',epochId:'other-lock'};
    await assert.rejects(startPinned(scope,fixture));
    fstatSync(fixture.leaseFd);
    assert.equal(child.exitCode,null);
  });

  await t.test('CAS-only startup has no supervisor channel',async t=>{
    const scope={installationId:'fixture',storeId:'main',generationId:'gen',epochId:'cas-only'};
    const peer=await startMainReceiptBindingPeerFixture(scope);
    t.after(()=>closeMainReceiptBindingPeerFixture(peer));
    await elect(peer,scope,{...winnerTemplate,bindingSha256:'5'.repeat(64)});
    assert.throws(()=>takeMainReceiptSupervisorChannelFixture(peer));
  });

  await t.test('absence and authority loss yield no snapshot',async t=>{
    const absent=await start('absent',t);
    await assert.rejects(absent.channel.exchange(absent.hello));
    const lost=await start('lost',t);
    await elect(lost.peer,lost.hello.scope,lost.binding);
    process.kill(inspectMainReceiptBindingPeerFixture(lost.peer).authorityPid,'SIGKILL');
    await assert.rejects(lost.channel.exchange(lost.hello),{
      message:'Processo autoritativo da fixture 0019 indisponível.',
    });
    assert.throws(()=>inspectMainReceiptBindingPeerFixture(lost.peer));
  });
});
