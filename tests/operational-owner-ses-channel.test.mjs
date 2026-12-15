import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {captureAttemptDelivery} from '../server/attempt-delivery-binding.mjs';
import {providerDiagnosticBinding} from '../server/intake/provider-diagnostics-contract.mjs';
import {createProviderDiagnosticsChannelFixture,refreshProviderDiagnostics,closeProviderDiagnosticsChannel}
  from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {composeOwnerSesCoordinator,isOwnerSesCoordinator} from '../server/intake/operational-owner-ses-coordinator.mjs';
import {
  assertOwnerSesCoordinatorChannel, assertOwnerSesServiceChannel, closeOwnerSesChannel, createOwnerSesChannelFixture,
  loadOwnerSesCoordinatorChannel, loadOwnerSesServiceChannel, requestOwnerSesDelivery, runOwnerSesServiceLoop,
} from '../server/intake/operational-owner-ses-channel.mjs';

const saved = Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(key => [key,process.env[key]]));
test.before(() => {
  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});
test.after(() => {
  for (const [key,value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const owner = 'owner@example.invalid', sender = 'sender@example.invalid';
const topicArn = 'arn:aws:sns:us-east-2:123456789012:posta';
const config = {
  protocol:'POSTA_OWNER_SES_CONFIG_V1',senderRoleArn:'arn:aws:iam::123456789012:role/SendOwner',
  diagnostics:{
    protocol:'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2',installationId:'a',generationId:'b',epochId:'c',tenantId:'tenant',
    sender,region:'us-east-2',accountId:'123456789012',roleArn:'arn:aws:iam::123456789012:role/ReadOnly',
    identity:'example.invalid',configurationSet:'test',topicArn,subscriptionArn:topicArn+':'+randomUUID(),
    appUrl:'https://posta.example.invalid',ownerEmail:owner,sendEnabled:false,testEnabled:true,providerMode:'ses',
  },
};
const attempt = randomUUID();
const job = {
  id:randomUUID(),tenant:'tenant',campaign:'campaign',contact:'contact',email:owner,mode:'ses-test',
  status:'processing',token:'a'.repeat(64),html:'<p>Confirmação\nprivada</p>',subject:'[TESTE INTERNO] Assunto',
  sender:JSON.stringify({name:'Nome',address:sender}),reply_to:sender,created:new Date().toISOString(),
};
const unavailable = {message:'owner SES channel unavailable'};

// In-memory duplex transport with one preamble, request and receipt.
function pair({peerConfig=config,intercept=frame=>frame}={}) {
  const queues = {coordinator:[], 'owner-ses':[]};
  const pending = {}, closed = [], frames = [];
  function side(role, peer, config) {
    return createOwnerSesChannelFixture({
      role, config,
      read() {
        if (queues[role].length) return Promise.resolve(queues[role].shift());
        if (closed.length) throw new Error('closed');
        return new Promise((resolve,reject)=>{ pending[role]={resolve,reject}; });
      },
      async write(frame) {
        frames.push(frame);
        const value = intercept(frame);
        if (pending[peer]) {
          pending[peer].resolve(value);
          delete pending[peer];
        } else queues[peer].push(value);
      },
      close() {
        closed.push(role);
        for (const waiter of Object.values(pending)) waiter.reject(new Error('private transport failure'));
      },
    });
  }
  const coordinator = side('coordinator','owner-ses',config);
  const service = side('owner-ses','coordinator',peerConfig);
  return {coordinator,service,closed,frames};
}

test('coordinator refuses stale observations, different generations, naked jobs or missing exclusion',async t => {
  const {coordinator,service,frames} = pair();
  t.after(()=>{closeOwnerSesChannel(coordinator);closeOwnerSesChannel(service);});
  let request;
  const channel = createProviderDiagnosticsChannelFixture({role:'coordinator',config:config.diagnostics,
    async write(value){request = value;}, close(){},
    async read(){return {...request,diagnostic:{configuration:providerDiagnosticBinding(config.diagnostics),
      checkedAt:new Date().toISOString(),ready:false,testReady:true,remaining:1,maxSendRate:1,reason:'observed'}};}});
  t.after(()=>closeProviderDiagnosticsChannel(channel));
  const diagnostics = {channel,config:config.diagnostics};
  const guard = {hostId:'test',withSendFence(){},verifySendFence(){},assertSendingAllowed(){}};
  assert.throws(()=>composeOwnerSesCoordinator(diagnostics,coordinator,config,{}));
  assert.throws(()=>composeOwnerSesCoordinator({...diagnostics,config:{...config.diagnostics,generationId:'other'}},
    coordinator,config,guard));
  const composed = composeOwnerSesCoordinator(diagnostics,coordinator,config,guard);
  assert.equal(isOwnerSesCoordinator(composed),true);
  assert.equal(isOwnerSesCoordinator({...composed}),false);
  const {ownerTest:{delivery}} = composed;
  assert.throws(()=>delivery.remaining());
  await refreshProviderDiagnostics(channel);
  assert.equal(delivery.remaining(),1);
  await assert.rejects(delivery.sendV2(job,()=>true));
  const payload = captureAttemptDelivery(job,attempt);
  await assert.rejects(delivery.sendV2(payload));
  assert.equal(frames.length,0);
  const pending = delivery.sendV2(payload,()=>true);
  await refreshProviderDiagnostics(channel);
  await Promise.all([assert.rejects(pending,unavailable),
    assert.rejects(runOwnerSesServiceLoop(service,async()=> 'unexpected'),unavailable)]);
  assert.deepEqual(frames,[frames[0],{...frames[0],refused:true}]);
  closeOwnerSesChannel(coordinator);
  closeOwnerSesChannel(service);
});

test('only the test selector admits fixtures and production loaders refuse this process', () => {
  assert.throws(()=>loadOwnerSesCoordinatorChannel(config),unavailable);
  assert.throws(()=>loadOwnerSesServiceChannel(config),unavailable);
  delete process.env.POSTA_TEST_SLICE;
  try { assert.throws(()=>pair(),unavailable); }
  finally { process.env.POSTA_TEST_SLICE = '1'; }
});

test('one correlated request leaves two pinned but spent endpoints until explicit shutdown', async () => {
  const {coordinator,service,closed,frames} = pair();
  assert.equal(assertOwnerSesCoordinatorChannel(coordinator,config),coordinator);
  assert.equal(assertOwnerSesServiceChannel(service,config),service);
  assert.throws(()=>assertOwnerSesServiceChannel(coordinator,config),unavailable);
  assert.throws(()=>assertOwnerSesCoordinatorChannel(service,config),unavailable);
  assert.throws(()=>assertOwnerSesCoordinatorChannel(coordinator,{...config,senderRoleArn:config.senderRoleArn+'B'}),unavailable);
  let calls = 0;
  const send = async (received,id) => {
    calls++;
    assert.deepEqual({...received},job);
    assert.equal(id,attempt);
    assert.ok(Object.isFrozen(received));
    return 'message-1';
  };
  const loop = runOwnerSesServiceLoop(service,send);
  let handoffs = 0;
  const request = requestOwnerSesDelivery(coordinator,job,attempt,()=>{
    assert.equal(frames.length,1);
    handoffs++;
    return true;
  });
  await Promise.all([
    assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable),
    assert.rejects(runOwnerSesServiceLoop(service,send),unavailable),
    loop, request.then(id=>assert.equal(id,'message-1')),
  ]);
  assert.equal(calls,1);
  assert.equal(frames.length,3);
  assert.equal(handoffs,1);
  assert.deepEqual(Object.keys(frames[2]).sort(),['protocol','providerId','requestHash']);
  assert.equal(frames[2].requestHash,frames[1].requestHash);
  assert.doesNotMatch(JSON.stringify([frames[0],frames[2]]),/privada|example.invalid|SendOwner/);
  assert.throws(()=>assertOwnerSesCoordinatorChannel(coordinator,config),unavailable);
  await assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable);
  assert.deepEqual(closed,[]);
  closeOwnerSesChannel(service);
  closeOwnerSesChannel(coordinator);
  assert.deepEqual(closed.sort(),['coordinator','owner-ses']);
});

test('V1 sender that would exit after the receipt receives no request',async () => {
  const {coordinator,service,frames} = pair({intercept:frame=>({...frame,protocol:'POSTA_OWNER_SES_CHANNEL_V1'})});
  await Promise.all([
    assert.rejects(runOwnerSesServiceLoop(service,async()=> 'unexpected'),unavailable),
    assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable),
  ]);
  assert.equal(frames.length,1);
  assert.equal(frames[0].protocol,'POSTA_OWNER_SES_CHANNEL_V2');
});

test('wrong generation and sender role stop before releasing the job', async () => {
  for (const peerConfig of [
    {...config,diagnostics:{...config.diagnostics,generationId:'another'}},
    {...config,senderRoleArn:config.senderRoleArn+'B'},
  ]) {
    const {coordinator,service,frames} = pair({peerConfig});
    await Promise.all([
      assert.rejects(runOwnerSesServiceLoop(service,async()=> 'unexpected'),unavailable),
      assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable),
    ]);
    assert.equal(frames.length,1);
  }
});

test('invalid job or attempt burns the local channel before a write',async () => {
  for (const [input,id] of [[{...job,email:sender},attempt],[{...job,attemptId:attempt},attempt],[job,'wrong']]) {
    const {coordinator,frames} = pair();
    await assert.rejects(requestOwnerSesDelivery(coordinator,input,id,()=>true),unavailable);
    await assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable);
    assert.equal(frames.length,0);
  }
});

test('service rejects a previous pair’s frame, altered job, attempt, extras or oversize before handoff',async () => {
  const original = pair();
  await Promise.all([runOwnerSesServiceLoop(original.service,async()=> 'first'),
    requestOwnerSesDelivery(original.coordinator,job,attempt,()=>true)]);
  const replay = original.frames[1];
  for (const alter of [
    ()=>replay, frame=>({...frame,attemptId:randomUUID()}),
    frame=>({...frame,job:{...frame.job,html:'changed'}}),frame=>({...frame,extra:true}),
    frame=>({...frame,job:{...frame.job,html:'x'.repeat(6*1024*1024)}}),
  ]) {
    const {coordinator,service} = pair({intercept:frame=>frame.job?alter(frame):frame});
    let sends = 0;
    await Promise.all([
      assert.rejects(runOwnerSesServiceLoop(service,async()=>{ sends++; return 'unexpected'; }),unavailable),
      assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable),
    ]);
    assert.equal(sends,0);
  }
});

for (const failure of ['provider error','invalid ID','dropped reply','different request','extra field']) {
  test(failure+' never permits retransmission or exposes provider details',async () => {
    const {coordinator,service,closed} = pair({intercept(frame) {
      if (!frame.providerId) return frame;
      if (failure === 'dropped reply') {
        closeOwnerSesChannel(service);
        throw new Error('secret transport details');
      }
      if (failure === 'different request') return {...frame,requestHash:'a'.repeat(64)};
      return {...frame,privateData:owner};
    }});
    let calls = 0;
    const send = async () => {
      calls++;
      if (failure === 'provider error') throw new Error('secret provider text');
      return failure === 'invalid ID' ? 'invalid id' : 'message-2';
    };
    const loop = runOwnerSesServiceLoop(service,send);
    await Promise.all([
      ['different request','extra field'].includes(failure) ? loop : assert.rejects(loop,unavailable),
      assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable),
    ]);
    await assert.rejects(requestOwnerSesDelivery(coordinator,job,randomUUID(),()=>true),unavailable);
    await assert.rejects(runOwnerSesServiceLoop(service,send),unavailable);
    assert.equal(calls,1);
    assert.deepEqual(closed, failure === 'dropped reply' ? ['owner-ses'] : []);
    closeOwnerSesChannel(coordinator);
    closeOwnerSesChannel(service);
    assert.equal(closed.length,2);
  });
}

test('omitting the final fence check cannot hand a job to the service',async () => {
  const {coordinator,service,frames,closed} = pair();
  await Promise.all([
    assert.rejects(runOwnerSesServiceLoop(service,async()=> 'unexpected'),unavailable),
    assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt),unavailable),
  ]);
  assert.deepEqual(frames,[frames[0],{...frames[0],refused:true}]);
  assert.deepEqual(closed,[]);
  closeOwnerSesChannel(coordinator);
  closeOwnerSesChannel(service);
});

test('a refusal requires the same challenge and the exact control fields',async () => {
  for (const change of [{challenge:'0'.repeat(64)},{unexpected:true}]) {
    const {coordinator,service,closed} = pair({
      intercept:frame=>frame.refused ? {...frame,...change} : frame,
    });
    let sends = 0;
    await Promise.all([
      assert.rejects(runOwnerSesServiceLoop(service,async()=> { sends++; return 'unexpected'; }),unavailable),
      assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>false),unavailable),
    ]);
    assert.equal(sends,0);
    assert.deepEqual(closed,['owner-ses']);
    closeOwnerSesChannel(coordinator);
  }
});

test('final authorization must be synchronous, true and leave the channel open',async () => {
  for (const deny of [()=>false,()=>1,()=>undefined,async()=>true,async()=>{throw new Error('secret');},()=>{throw new Error('private');},
    channel=>{closeOwnerSesChannel(channel);return true;}]) {
    const {coordinator,service,frames,closed} = pair();
    let handoffs = 0, sends = 0;
    await Promise.all([
      assert.rejects(runOwnerSesServiceLoop(service,async()=> { sends++; return 'unexpected'; }),unavailable),
      assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>{
        handoffs++;
        return deny(coordinator);
      }),unavailable),
    ]);
    assert.equal(handoffs,1);
    assert.equal(sends,0);
    if (closed.length) {
      assert.equal(frames.length,1);
      assert.deepEqual(closed,['coordinator','owner-ses']);
    } else {
      assert.deepEqual(frames,[frames[0],{...frames[0],refused:true}]);
    }
    assert.throws(()=>assertOwnerSesServiceChannel(service,config),unavailable);
    await assert.rejects(requestOwnerSesDelivery(coordinator,job,attempt,()=>true),unavailable);
    closeOwnerSesChannel(coordinator);
    closeOwnerSesChannel(service);
  }
});

// Exercise the production FD selector with two isolated local processes.
// The harness supplies only synthetic inputs and never loads the AWS runtime.
test('Linux FD34 transfers a fragmented job once, refuses a challenge and never retries a lost receipt',
  {skip:process.platform !== 'linux'}, () => {
    const moduleUrl = new URL('../server/intake/operational-owner-ses-channel.mjs',import.meta.url);
    const child = `
      import assert from 'node:assert/strict';
      import * as api from ${JSON.stringify(moduleUrl.href)};
      const config = ${JSON.stringify(config)}, job = ${JSON.stringify(job)}, attempt = ${JSON.stringify(attempt)};
      const drop = process.env.SCENARIO === 'drop';
      const refuse = process.env.SCENARIO === 'refuse';
      job.html = job.html.repeat(40000);
      const unavailable = {message:'owner SES channel unavailable'};
      if (process.env.POSTA_INTAKE_ROLE === 'owner-ses') {
        assert.throws(()=>api.loadOwnerSesCoordinatorChannel(config),unavailable);
        const channel = api.loadOwnerSesServiceChannel(config);
        api.assertOwnerSesServiceChannel(channel, config);
        let count = 0;
        const send = async (value,id) => {
          assert.equal(id,attempt);
          assert.deepEqual({...value},job);
          count++;
          if (drop) api.closeOwnerSesChannel(channel);
          return 'local-id';
        };
        const loop = api.runOwnerSesServiceLoop(channel,send);
        if (drop || refuse) await assert.rejects(loop,unavailable);
        else await loop;
        await assert.rejects(api.runOwnerSesServiceLoop(channel,send),unavailable);
        assert.equal(count,refuse ? 0 : 1);
        assert.throws(()=>api.loadOwnerSesServiceChannel(config),unavailable);
      } else {
        assert.throws(()=>api.loadOwnerSesServiceChannel(config),unavailable);
        const channel = api.loadOwnerSesCoordinatorChannel(config);
        api.assertOwnerSesCoordinatorChannel(channel, config);
        const request = api.requestOwnerSesDelivery(channel,job,attempt,()=>!refuse);
        if (drop || refuse) await assert.rejects(request,unavailable);
        else assert.equal(await request,'local-id');
        await assert.rejects(api.requestOwnerSesDelivery(channel,job,attempt),unavailable);
        assert.throws(()=>api.loadOwnerSesCoordinatorChannel(config),unavailable);
      }
    `;
    const launcher = `
import json, os, socket, subprocess, sys, uuid
command = json.load(sys.stdin)
launch = """
import os, sys
source = int(sys.argv[1])
os.dup2(source, 34, inheritable=True)
if source != 34:
    os.close(source)
if os.getuid() == 0:
    os.setgroups([])
    os.setgid(65534)
    os.setuid(65534)
os.environ['SYSTEMD_EXEC_PID'] = str(os.getpid())
os.execv(sys.argv[2], sys.argv[2:])
"""
for scenario in ('accept','drop','refuse'):
    children = []
    try:
        left, right = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM)
        with left, right:
            for role, endpoint in [('owner-ses',left), ('coordinator',right)]:
                endpoint.setblocking(False)
                endpoint.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 16384)
                fd = endpoint.fileno()
                env = dict(NODE_ENV='production', POSTA_INTAKE_ROLE=role,
                           INVOCATION_ID=uuid.uuid4().hex, SCENARIO=scenario)
                children.append(subprocess.Popen([sys.executable, '-c', launch, str(fd), *command],
                    pass_fds=(fd,), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL))
        codes = [child.wait(timeout=25) for child in children]
        if codes != [0,0]:
            raise RuntimeError('FD34 children failed: '+str(codes))
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.wait()
`;
    const command = [process.execPath, '--no-addons', '--permission', '--allow-fs-read=/proc/self/fdinfo/34',
      '--allow-fs-read='+fileURLToPath(new URL('../server',import.meta.url)), '--input-type=module','--eval',child];
    const result = spawnSync('python3',['-B','-c',launcher],{
      input:JSON.stringify(command), encoding:'utf8',timeout:60000,maxBuffer:16384,
    });
    assert.ifError(result.error);
    assert.equal(result.status,0,result.stderr);
  });
