import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {readSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {negotiateOwnerRevisionWrite,beginOwnerRevisionScope,assertOwnerRevisionScope,endOwnerRevisionScope,
  assertClosedOwnerRevisionLiveSelection} from '../server/intake/operational-owner-revision-scope.mjs';
import {bindOwnerAuthRequest,bindOwnerRevisionRequest} from '../server/intake/owner-revision-operation.mjs';

const archive = {
  installationId:'i-1',tenantId:'tenant',generationId:'g',epochId:'e',policyVersion:'v1.0',
  storeId:'main',mainDev:'0',mainIno:'7',actor:'owner:1',campaign:'camp:1',
  schemaVersion:'0019',checkpointVersion:2,
  planSha256:'c629cc6c706cb25253a7a64a17f87d23cec6403c2341ab43aad4a235aa2ec068',
  catalogueSha256:'f4b3ee8336e76a7fded887699c9716589c6de3ccf6950dc7b92ebbef38bc7084',
  anchorSha256:'a'.repeat(64),originSha256:'b'.repeat(64),
};
const selection = {archive,activeMainDev:'0',activeMainIno:'8'};
const request = {installationId:'i-1',tenant:'tenant',storeId:'main',actor:'owner:1',campaign:'camp:1',
  operationId:'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa',payload:{action:'approve',revision:'revision:1'}};
const approval = bindOwnerRevisionRequest(selection,request);
const {operationUuid,operationId,requestDigest} = approval;
const recovery = {operationUuid,operationId,requestDigest,operationKind:'reconcile-committed'};
const scenario = process.argv[2];

async function exercise() {
  assert.equal(process.env.NODE_ENV,'production');
  assert.equal(process.env.POSTA_TEST_SLICE,undefined);
  const buf = Buffer.alloc(4097);
  const handoff = JSON.parse(buf.subarray(0,readSync(8,buf)));
  const session = await negotiateOwnerRevisionWrite(handoff);
  assert.equal(session.report.grant,false);
  assert.equal(session.report.send,false);
  const start = binding => beginOwnerRevisionScope(session,selection,binding);
  const verify = (scope,binding) => assertOwnerRevisionScope(session,scope,selection,binding);
  const close = (scope,binding) => endOwnerRevisionScope(session,scope,selection,binding);
  if (scenario.startsWith('grant-recovery')) {
    const binding = {...recovery,action:'reconcile'};
    assert.equal(session.report.mode,'recovery');
    assert.throws(() => assertClosedOwnerRevisionLiveSelection(session,selection));
    if (scenario === 'grant-recovery-drift') {
      await assert.rejects(start({...binding,operationKind:'reconcile-uncommitted'}));
      assert.throws(session.check);
    } else {
      const scope = await start(binding);
      assert.equal(verify(scope,binding),null);
      await close(scope,binding);
      await assert.rejects(start(binding));
    }
    return;
  }
  assert.equal(session.report.mode,'normal');
  assertClosedOwnerRevisionLiveSelection(session,selection);
  if (['grant-send','grant-digest','grant-clock','grant-stale'].includes(scenario)) {
    await assert.rejects(start(approval));
    assert.throws(session.check);
    return;
  }
  const scope = await start(approval);
  const {lower,upper} = verify(scope,approval);
  assert.ok(lower > 0n && upper > lower);
  if (scenario === 'grant-parallel') await assert.rejects(start(approval));
  else if (scenario === 'grant-copy') assert.throws(() => verify({...scope},approval));
  else if (scenario === 'grant-drift') assert.throws(() => verify(scope,{...approval,requestDigest:'0'.repeat(64)}));
  else if (scenario === 'grant-end') await assert.rejects(close(scope,approval));
  else if (scenario === 'grant-expiry') {
    const expiry = Number(upper/1000000n)+100;
    const pending = endOwnerRevisionScope(session,scope,selection,approval,expiry);
    // Hold this worker's continuation until after expiry, even on a fast peer.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,150);
    await assert.rejects(pending);
    assert.throws(session.check);
  }
  else {
    assert.equal(scenario,'grant-normal');
    await close(scope,approval);
    assertClosedOwnerRevisionLiveSelection(session,selection);
    const review = bindOwnerRevisionRequest(selection,{...request,operationId:'bbbbbbbb-bbbb-4bbb-abbb-bbbbbbbbbbbb',
      payload:{action:'review',purpose:'Treinamento',windowStart:'2026-12-16T10:00:00.000Z',windowEnd:'2026-12-16T12:00:00.000Z'}});
    const second = await start(review);
    assert.ok(verify(second,review).upper > lower);
    await close(second,review);
    assert.throws(() => verify(scope,approval));
  }
  assert.throws(session.check);
}

if (scenario?.startsWith('grant-')) {
  await exercise();
  process.stdout.write('closed\n');
} else {
  test('domain fingerprints bind scope and omit credentials and private request fields',() => {
    assert.equal(operationId,'7806e6b4ef160d198bb2515623056e8bf84e2e18f2fa402ed956a876a8f5ba6f');
    const other = bindOwnerRevisionRequest(selection,{...request,payload:{action:'approve',revision:'other'}});
    assert.equal(other.operationId,operationId);
    assert.notEqual(other.requestDigest,requestDigest);
    for (const field of ['installationId','tenant','storeId','actor','campaign'])
      assert.throws(() => bindOwnerRevisionRequest(selection,{...request,[field]:'other'}));
    const secret = randomBytes(32), session = randomBytes(32).toString('hex');
    const anchor = {...archive,ownerEmail:'owner@example.invalid',authFingerprintKeyId:'key',
      authFingerprintKeySha256:createHash('sha256').update(secret).digest('hex')};
    const login = {operation:'auth.login',operationId:operationUuid,session:'',payload:{email:anchor.ownerEmail}};
    const logout = {operation:'auth.logout',operationId:operationUuid,session,payload:{}};
    const first = bindOwnerAuthRequest(selection,anchor,login);
    const last = bindOwnerAuthRequest(selection,anchor,logout,secret);
    assert.notEqual(first.operationId,last.operationId);
    assert.ok(!JSON.stringify(first).includes(anchor.ownerEmail));
    assert.ok(!JSON.stringify(last).includes(session));
    assert.throws(() => bindOwnerAuthRequest(selection,anchor,{...login,payload:{...login.payload,password:'private'}}));
    assert.throws(() => bindOwnerAuthRequest(selection,anchor,logout,randomBytes(32)));
  });
  const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py',import.meta.url));
  for (const name of ['normal','parallel','copy','drift','end','expiry','send','digest','clock','stale','recovery','recovery-drift']) {
    test('Python to Node V3 grant: '+name,{skip:process.platform !== 'linux' || process.getuid() === 0},()=>{
      const child = spawnSync('python3',['-I','-B',launcher,process.execPath,'--no-warnings',fileURLToPath(import.meta.url),'grant-'+name],{
        env:{PATH:process.env.PATH,NODE_ENV:'test',INVOCATION_ID:randomBytes(16).toString('hex')},
        input:JSON.stringify(name.startsWith('recovery') ? [selection,recovery] : selection),
        timeout:20000,encoding:'utf8',
      });
      assert.equal(child.status,0,child.stderr);
      assert.equal(child.stdout,'closed\n');
    });
  }
}
