import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createMainV3Fixture,createMainV3Supervisor,createMainV3Diagnostics} from './helpers/operational-main-v3-fixture.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {createProviderDiagnosticsChannelFixture,closeProviderDiagnosticsChannel} from '../server/intake/operational-provider-diagnostics-channel.mjs';
import {createProviderDiagnosticsEngine} from '../server/operational-provider-diagnostics-engine.mjs';
import {createDeliveryCore} from '../server/delivery-core.mjs';
import {composeOwnerSesCoordinator} from '../server/intake/operational-owner-ses-coordinator.mjs';
import {createOwnerSesChannelFixture,closeOwnerSesChannel} from '../server/intake/operational-owner-ses-channel.mjs';
import {runOwnerSesRuntime} from '../scripts/owner-ses-runtime.mjs';

import {createCampaignApprovalOperations} from '../server/campaign-approvals-engine.mjs';
import {parseStoredCampaign} from '../server/campaign-content-contract.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';

const approvals = createCampaignApprovalOperations(parseStoredCampaign);
const origin = 'https://posta.example.invalid';
const owner = 'owner@example.invalid';
const valid = {email:owner,confirmName:'Curso'};
const linux = {skip:process.platform !== 'linux'};
const saved = {NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
test.after(() => {
  for (const [key,value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

async function start(t, options = {}) {
  const f = await createMainV3Fixture({
    staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,
    revisionIdentity:true,revisionReceipts:!!options.fd7,contacts:1,
    beforeSeal(db) {
      db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('owner-contact','tenant',owner,'Owner','Teste','subscribed',1,'fixture',new Date().toISOString());
      db.exec("INSERT INTO users VALUES('other','tenant','other@example.invalid','Other','fixture'); INSERT INTO sessions VALUES('other-session','other',9999999999999); INSERT INTO sessions VALUES('expired','actor',1)");
      const now = Date.now();
      const store = operationalScheduleStore(db);
      const review = {tenant:'tenant',actor:'actor',campaign:'campaign',purpose:'Cursos',now,
        windowStart:new Date(now+(options.future ? 600000 : -60000)).toISOString(),windowEnd:new Date(now+(options.approvalDuration ?? 3600000)).toISOString()};
      const {id:revision} = approvals.createCampaignRevisionInTransaction(store,review);
      if (!options.unapproved) approvals.approveCampaignRevisionInTransaction(store,{...review,revision,actor:options.actor ?? 'actor'});
      options.seed?.(db);
    },
  });
  t.after(() => f.close());
  const context = await f.load();
  t.after(() => context.close());
  const supervisor = createMainV3Supervisor(context,'normal',true);
  t.after(() => closeOperationalSupervisorSession(supervisor));
  const v1 = createMainV3Diagnostics(context);
  t.after(() => closeProviderDiagnosticsChannel(v1.channel));
  const config = {...v1.config,protocol:'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2',sendEnabled:false,testEnabled:true};
  const status = () => ({
    mode:'ses',sender:config.sender,identity:config.identity,region:config.region,
    ready:false,testEnabled:true,testReady:options.ready ?? true,testRecipient:owner,
    diagnostics:{checkedAt:new Date().toISOString(),account:{remaining:10,maxSendRate:1}},
  });
  const provider = {status,mode:'ses',owner,remaining:()=>10,async refresh() {}};
  const engine = createProviderDiagnosticsEngine(config,provider,async () => ({
    Account:config.accountId,Arn:'arn:aws:sts::123456789012:assumed-role/ReadOnlyPosta/session',
  }));
  let request;
  const channel = createProviderDiagnosticsChannelFixture({role:'coordinator',config,
    async write(value) { request=value; },
    async read() { return {...request,diagnostic:await engine.refresh()}; },close(){}});
  t.after(() => closeProviderDiagnosticsChannel(channel));
  const commands = [], closedEndpoints = [];
  function read() {
    const db = new DatabaseSync(f.mainPath,{readOnly:true});
    try {
      return {
        jobs:db.prepare('SELECT id,status,mode,email,provider_id FROM jobs').all(),
        attempts:db.prepare('SELECT attempt_id,state,channel,provider_id FROM maintenance_send_attempts').all(),
        operations:db.prepare('SELECT operation_id,kind,state FROM maintenance_operations').all(),
        history:db.prepare('SELECT operation_type FROM posta_freshness_log ORDER BY position').all().map(row=>row.operation_type),
        leases:db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'posta_maintenance_lease:%'").get().n,
      };
    } finally { db.close(); }
  }
  const delivery = createDeliveryCore({APP_URL:origin,VERIFIED_SENDER_EMAIL:config.sender,SES_CONFIGURATION_SET:options.configurationSet ?? config.configurationSet},
    provider,{sesClient:{async send(command) {
      commands.push({name:command.constructor.name,input:command.input,before:read()});
      if (options.fail) throw new Error('sensitive outbound exception');
      if (options.loseConfirmation) f.holdConfirm();
      return {MessageId:'synthetic-message-id'};
    }}});
  let held = false, admissions = 0, afterAdmission = 0;
  const fence = Object.freeze({});
  const ownerTest = {delivery, hostId:'synthetic-host',
    assertSendingAllowed(value,tenant) {
      admissions++;
      return held && value===fence && tenant==='tenant' && !options.intakeBlocked && !(options.decline && admissions>1);
    },
    async withSendFence(action) {
      held = true;
      try {
        const result = action(fence);
        if (options.reenter) action(fence);
        return await result;
      } finally { held = false; }
    },
    verifySendFence(value) {
      if (admissions>1) afterAdmission++;
      return {held,valid:value===fence && !options.revoked && closedEndpoints.length===0 &&
      !(options.loseFence && afterAdmission>=options.loseFence),generation:config.generationId,
      hostId:'synthetic-host',bootId:'11111111-1111-4111-8111-111111111111',localGeneration:'22222222-2222-4222-8222-222222222222'}; },
  };
  const pair = options.fd7 ?? domainChannelPair();
  let diagnostics = options.legacy ? v1 : {channel,config,...(!options.unbound && {ownerTest})};
  if (options.privateSender) {
    const material = {
      config:{protocol:'POSTA_OWNER_SES_CONFIG_V1', diagnostics:config,
        senderRoleArn:'arn:aws:iam::'+config.accountId+':role/OwnerTestOnly'},
      credentials:{accessKeyId:'ASIA'+'A'.repeat(16),secretAccessKey:'A'.repeat(40),
        sessionToken:'syntheticToken',expiration:new Date(Date.now()+120000).toISOString()},
    };
    const hello = Promise.withResolvers(), job = Promise.withResolvers(), reply = Promise.withResolvers();
    let challenged = false;
    const endpoint = (role,receive,write) => createOwnerSesChannelFixture({role,config:material.config,
      read:async () => (await receive()) ?? Promise.reject(new Error('peer closed')),write,
      close() { closedEndpoints.push(role); hello.resolve(null); job.resolve(null); reply.resolve(null); }});
    const coordinator = endpoint('coordinator',() => {
      if (challenged) return reply.promise;
      challenged = true;
      if (options.beforeChallenge) return options.beforeChallenge().then(() => hello.promise);
      return hello.promise;
    },job.resolve);
    const service = endpoint('owner-ses',() => job.promise,value => {
      if (value.challenge) hello.resolve(value);
      else reply.resolve(options.corruptReply ? {...value,requestHash:'0'.repeat(64)} : value);
    });
    const stop = new AbortController();
    const ingress = options.ingressFence?.(config);
    const runtime = runOwnerSesRuntime(service,material,{
      createSts:() => ({async send() {
        return {Account:config.accountId,Arn:'arn:aws:sts::'+config.accountId+':assumed-role/OwnerTestOnly/test-session',
          $metadata:{httpStatusCode:200}};
      },destroy(){}}),
      createSes:() => ({async send(command) {
        if (ingress) return ingress.syntheticStart(command,commands,read);
        commands.push({name:command.constructor.name,input:command.input,before:read(),held});
        if (options.loseConfirmation) f.holdConfirm();
        if (options.fail) throw new Error('private provider exception');
        return {MessageId:'synthetic-private-id',$metadata:{httpStatusCode:200}};
      },destroy(){}}),
    },stop.signal).then(()=>true,()=>false);
    t.after(async () => { stop.abort(); closeOwnerSesChannel(coordinator); await runtime; });
    const {hostId,withSendFence,verifySendFence,assertSendingAllowed} = ingress ?? ownerTest;
    diagnostics = composeOwnerSesCoordinator({channel,config},coordinator,material.config,{
      hostId,withSendFence,verifySendFence,assertSendingAllowed:(value,tenant) =>
        !(challenged && options.denyAtChallenge) && assertSendingAllowed(value,tenant),
    });
  }
  const loop = runOperationalDomainRequests(pair.coordinator,context,supervisor,diagnostics).catch(()=>{});
  if (options.fd7) {
    t.after(async () => { pair.close(); await loop; });
    return {commands,read,f,closedEndpoints};
  }
  const server = createOperationalApplication({channel:pair.application,appUrl:origin}).listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async () => {
    pair.close(); await loop;
    server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  });
  const post = async (body = valid,{campaign='campaign',operation=randomUUID(),cookie='posta_session=fixture-session',source=origin,path='send-test'}={}) => {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/api/campaigns/'+campaign+'/'+path,{
      method:'POST', headers:{cookie,origin:source,connection:'close','content-type':'application/json','x-posta-operation-id':operation},
      body:typeof body==='string'?body:JSON.stringify(body),
    });
    assert.match(response.headers.get('content-type') ?? '', /^application\/json\b/,
      `Expected JSON from owner test, HTTP ${response.status}`);
    return {status:response.status,body:await response.json(),operation:response.headers.get('x-posta-operation-id')};
  };
  const inspect = async (operation, {campaign='campaign',cookie='posta_session=fixture-session'}={}) => {
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/api/campaigns/'+campaign+'/send-test/'+operation,{
      headers:{cookie,connection:'close'},
    });
    assert.equal(response.headers.get('cache-control'),'no-store');
    return {status:response.status,body:await response.json()};
  };
  return {post,inspect,commands,read,f,closedEndpoints};
}

test('FD7 review, approval and private owner test share one MAIN journal',linux,async t => {
  const {exerciseApprovedOwner} = await import('./helpers/operational-owner-approved-fd7.mjs');
  await exerciseApprovedOwner(t,start,import.meta.url);
});

for (const expired of [false,true]) test('owner approval at private challenge is '+(expired?'expired':'active'),linux,async t => {
  // Preserve the checkpoint writer barrier. Only the local wall clock
  // advances, leaving the supervisor session and provider credential valid.
  const startTime = Date.now();
  t.mock.timers.enable({apis:['Date'],now:startTime});
  let challenges = 0;
  const app = await start(t,{privateSender:true,approvalDuration:1000,async beforeChallenge() {
    challenges++;
    t.mock.timers.setTime(startTime+(expired ? 1001 : 999));
  }});
  assert.equal((await app.post()).status,expired ? 503 : 201);
  assert.equal(challenges,1);
  const rows = app.read();
  assert.equal(rows.attempts.length,1);
  assert.equal(rows.attempts[0].state,expired ? 'uncertain' : 'accepted');
  assert.equal(rows.leases,0);
  assert.deepEqual(rows.history,['owner-test-prepare','owner-test-finish']);
  assert.equal(app.commands.length,expired ? 0 : 1);
  assert.notEqual((await app.post()).status,201);
  assert.deepEqual(app.read(),rows);
  assert.equal(app.commands.length,expired ? 0 : 1);
});

for (const scenario of ['accepted','corruptReply','denyAtChallenge','loseConfirmation','fail']) {
  test('owner SES private service via HTTP and journal / '+scenario,linux,async t => {
    const {post,commands,read,closedEndpoints} = await start(t,{privateSender:true,[scenario]:true});
    const result = await post();
    const rows = read();
    const accepted = scenario === 'accepted';
    const providerAccepted = accepted || scenario === 'loseConfirmation';
    assert.deepEqual(closedEndpoints,[]);
    assert.equal(result.status,accepted ? 201 : 503,JSON.stringify({result,rows}));
    if (!accepted) assert.doesNotMatch(JSON.stringify(result.body),/synthetic-private-id|private provider exception/);
    assert.equal(commands.length,scenario === 'denyAtChallenge' ? 0 : 1);
    assert.equal(rows.attempts[0].state,providerAccepted ? 'accepted' : 'uncertain');
    assert.equal(rows.jobs[0].provider_id,providerAccepted ? 'synthetic-private-id' : null);
    if (scenario === 'denyAtChallenge') {
      assert.equal(rows.operations.length,1);
      assert.equal(rows.operations[0].state,'closed');
      assert.equal(rows.leases,0);
      assert.deepEqual(rows.history,['owner-test-prepare','owner-test-finish']);
    }
    if (commands.length) {
      const [{input,before,held,name}] = commands;
      assert.equal(held,true);
      assert.equal(name,'SendEmailCommand');
      assert.equal(before.attempts[0].state,'prepared');
      assert.deepEqual(input.Destination,{ToAddresses:[owner]});
      assert.equal(input.EmailTags.find(tag=>tag.Name==='posta_attempt').Value,rows.attempts[0].attempt_id);
    }
    assert.notEqual((await post()).status,201);
    assert.deepEqual(read(),rows);
    assert.equal(commands.length,scenario === 'denyAtChallenge' ? 0 : 1);
  });
}

test('owner test reconciliation uses the original operation without a second transmission', linux, async t => {
  const {post,inspect,read,commands} = await start(t,{privateSender:true});
  const operation = randomUUID();
  assert.equal((await inspect(operation)).status,404);
  assert.equal(commands.length,0);
  const accepted = await post(valid,{operation});
  assert.equal(accepted.status,201);
  const rows=read();
  const result={operationId:operation,campaign:'campaign',id:accepted.body.id,attemptState:'accepted',feedback:null,resendAllowed:false};
  for (const [cookie,status] of [['',401],['posta_session=expired',401],['posta_session=other-session',403],
    ['posta_session=fixture-session; posta_session=other-session',400]]) {
    assert.equal((await inspect(operation,{cookie})).status,status);
  }
  assert.equal((await inspect('invalid')).status,400);
  assert.equal((await inspect(randomUUID())).status,404);
  assert.equal((await inspect(operation,{campaign:'another'})).status,404);
  assert.deepEqual(await inspect(operation),{status:200,body:result});
  assert.deepEqual(await inspect(operation),{status:200,body:result});
  assert.deepEqual(read(),rows);
  assert.equal(commands.length,1);
});

test('HTTP/FD7 test persists a prepared owner-only attempt before one SES command and confirms both MAIN operations', linux, async t => {
  const {post,read,commands} = await start(t);
  const operation = randomUUID();
  const reply = await post(valid,{operation});
  assert.equal(reply.status,201,JSON.stringify({reply,rows:read()}));
  const rows = read();
  assert.equal(commands.length,1);
  const [{name,input,before}] = commands;
  assert.equal(name,'SendEmailCommand');
  assert.deepEqual(input.Destination,{ToAddresses:[owner]});
  assert.match(input.Content.Simple.Subject.Data,/^\[TESTE INTERNO\]/);
  assert.match(input.Content.Simple.Body.Html.Data,/Teste técnico solicitado pelo proprietário/);
  assert.equal(before.attempts[0].state,'prepared');
  assert.equal(before.jobs[0].status,'processing');
  assert.equal(before.leases,1);
  assert.deepEqual(before.history,['owner-test-prepare']);
  assert.equal(input.EmailTags.find(tag=>tag.Name==='posta_attempt').Value,rows.attempts[0].attempt_id);
  assert.deepEqual(reply,{status:201,operation,body:{status:'accepted',email:owner,id:rows.jobs[0].id}});
  assert.equal(rows.jobs.length,1);
  assert.equal(rows.jobs[0].mode,'ses-test');
  assert.equal(rows.jobs[0].provider_id,'synthetic-message-id');
  assert.equal(rows.jobs[0].status,'accepted');
  assert.equal(rows.attempts[0].state,'accepted');
  assert.equal(rows.operations[0].state,'closed');
  assert.equal(rows.operations[0].operation_id,operation);
  assert.equal(rows.leases,0);
  assert.deepEqual(rows.history,['owner-test-prepare','owner-test-finish']);
  assert.equal((await post(valid,{operation})).status,409);
  assert.equal((await post()).status,409);
  assert.equal((await post(valid,{path:'send'})).status,503);
  assert.deepEqual(read(),rows);
  assert.equal(commands.length,1);
});

test('concurrent owner requests for one draft produce one provider command and one durable receipt', linux, async t => {
  const {post, read, commands} = await start(t);
  const responses = await Promise.all([post(), post()]);
  assert.deepEqual(responses.map(r => r.status).sort(), [201, 409]);
  const winner = responses.find(r => r.status === 201);
  const rows = read();
  assert.equal(commands.length, 1);
  assert.equal(rows.jobs.length, 1);
  assert.equal(rows.attempts.length, 1);
  assert.equal(rows.operations.length, 1);
  assert.equal(rows.jobs[0].id, winner.body.id);
  assert.equal(rows.operations[0].operation_id, winner.operation);
  assert.equal(rows.attempts[0].state, 'accepted');
  assert.equal(rows.leases, 0);
  assert.deepEqual(rows.history, ['owner-test-prepare', 'owner-test-finish']);
});

test('HTTP rejects malformed payloads and MAIN rejects invalid session, owner, campaign or confirmation before reserving',linux,async t => {
  const {post,commands,read,f} = await start(t);
  for (const [body,options,status] of [
    [{...valid,tenant:'tenant'},{},400], [{...valid,mode:'ses'},{},400],
    ['{"email":"other@example.invalid","email":"owner@example.invalid","confirmName":"Curso"}',{},400],
    [valid,{operation:'invalid'},400], [valid,{cookie:''},401],
    [valid,{cookie:'posta_session=expired'},401], [valid,{cookie:'posta_session=other-session'},403],
    [valid,{cookie:'posta_session=fixture-session; posta_session=expired'},400],
    [valid,{source:'https://foreign.example.invalid'},403],
    [{...valid,email:'other@example.invalid'},{},400],
    [{...valid,confirmName:'Wrong'},{},400], [valid,{campaign:'missing'},404],
  ]) assert.equal((await post(body,options)).status,status);
  assert.deepEqual(read().jobs,[]);
  assert.equal(f.calls.includes('reserve'),false);
  assert.equal(commands.length,0);
});

for (const [label,options,status] of [
  ['campaign diagnostic only',{legacy:true},403],
  ['missing delivery capability',{unbound:true},403],
  ['different SES configuration set',{configurationSet:'unbound-events'},403],
  ['pending intake barrier',{intakeBlocked:true},503],
  ['negative diagnostic',{ready:false},403],
  ['duplicate entry to send fence',{reenter:true},503],
  ['invalid fence',{revoked:true},503],
  ['suppressed owner',{seed:db=>db.exec("INSERT INTO suppressions VALUES('tenant','OWNER@example.invalid','2026-01-01')")},400],
  ['unsubscribed owner',{seed:db=>db.exec("UPDATE contacts SET consent=0,status='unsubscribed' WHERE id='owner-contact'")},400],
  ['unapproved revision',{unapproved:true},409],
  ['future approval window',{future:true},409],
  ['approval from another actor',{actor:'other'},409],
  ['changed approved subject',{seed:db=>db.exec("UPDATE entities SET data=json_set(data,'$.subject','Alterado') WHERE id='campaign'")},409],
  ['maintenance',{seed:db=>db.exec("INSERT INTO meta VALUES('posta_maintenance_state','active')")},409],
]) test('no owner test reservation with '+label,linux,async t => {
  const {post,commands,read,f} = await start(t,options);
  assert.equal((await post()).status,status);
  assert.deepEqual(read().jobs,[]);
  assert.equal(f.calls.includes('reserve'),false);
  assert.equal(commands.length,0);
});

for (const fail of [true,false]) test(fail?'provider uncertainty remains durable without retry':'lost MAIN confirmation is never an HTTP success',linux,async t => {
  const {post,commands,read} = await start(t,{fail,loseConfirmation:!fail});
  const response = await post();
  assert.equal(response.status,503);
  assert.doesNotMatch(JSON.stringify(response.body),/sensitive|synthetic-message-id|owner@/);
  const before = read();
  assert.equal(before.attempts[0].state,fail?'uncertain':'accepted');
  assert.equal(before.jobs[0].status,fail?'failed':'accepted');
  assert.equal((await post()).status,503);
  assert.deepEqual(read(),before);
  assert.equal(commands.length,1);
});


test('a confirmed refusal after prepare cancels before starting the adapter',linux,async t => {
  const {post,commands,read} = await start(t,{decline:true});
  assert.equal((await post()).status,403);
  const rows = read();
  assert.equal(rows.attempts[0].state,'not_started');
  assert.equal(rows.jobs[0].status,'cancelled');
  assert.equal(rows.operations[0].state,'closed');
  assert.equal(rows.leases,0);
  assert.deepEqual(rows.history,['owner-test-prepare','owner-test-finish']);
  assert.equal((await post()).status,409);
  assert.equal(commands.length,0);
});

for (const [stage,loseFence] of [['before markStarted',1],['after markStarted',2]]) {
test('lost fence '+stage+' leaves the lease and attempt open, without a call',linux,async t => {
  const {post,commands,read} = await start(t,{loseFence});
  assert.equal((await post()).status,503);
  const rows = read();
  assert.equal(rows.attempts[0].state,'prepared');
  assert.equal(rows.jobs[0].status,'processing');
  assert.equal(rows.operations[0].state,'open');
  assert.equal(rows.leases,1);
  assert.deepEqual(rows.history,['owner-test-prepare']);
  assert.equal(commands.length,0);
});
}

test('lost prepare confirmation does not start the adapter or release its lease',linux,async t => {
  const {post,commands,read,f} = await start(t);
  f.holdConfirm();
  assert.equal((await post()).status,503);
  const rows = read();
  assert.equal(rows.attempts[0].state,'prepared');
  assert.equal(rows.jobs[0].status,'processing');
  assert.equal(rows.leases,1);
  assert.equal(commands.length,0);
});

test('FD32 ingress veto reaches the owner guard before reservation and at private challenge',linux,async t => {
  // Isolate descriptors from node:test and give this process a real socketpair.
  if (process.env.POSTA_TEST_FD32_CHILD !== '1') {
    const {spawnSync} = await import('node:child_process');
    const {fileURLToPath} = await import('node:url');
    const child = spawnSync('python3',['-B','-c',`
import os, socket, sys
left, right = socket.socketpair()
for sock, fd in ((left, 32), (right, 33)):
    sock.setblocking(False)
    os.dup2(sock.fileno(), fd, inheritable=True)
os.environ.pop('NODE_TEST_CONTEXT', None)
os.execv(sys.argv[1], sys.argv[1:])
`,process.execPath,'--test-name-pattern=^FD32 ingress veto',fileURLToPath(import.meta.url)],{
      env:{...process.env,NODE_ENV:'test',POSTA_TEST_FD32_CHILD:'1'},encoding:'utf8',timeout:90000,
    });
    assert.equal(child.status,0,child.stderr+child.stdout);
    assert.match(child.stdout,/FD32 veto verified/);
    return;
  }
  const {
    createOperationalIngressStagingFixture,submitOperationalIngressStaging,readOperationalIngressStaging,
    takeOperationalIngressStagedBody,finishOperationalIngressStagingClosed,closeOperationalIngressChannel,
    observeClosedIngressVeto,
  } = await import('../server/intake/operational-ingress-staging-channel.mjs');
  const coordinator = createOperationalIngressStagingFixture(32,'coordinator');
  const receiver = createOperationalIngressStagingFixture(33,'receiver');
  t.after(() => { closeOperationalIngressChannel(coordinator); closeOperationalIngressChannel(receiver); });
  assert.throws(() => observeClosedIngressVeto(receiver));
  assert.throws(() => observeClosedIngressVeto({}));
  assert.equal(observeClosedIngressVeto(coordinator),null);
  const veto = {send:false,persistenceConfirmed:false};
  let stage, remote, blocked = 0;
  const options = {
    privateSender:true,
    get intakeBlocked() {
      // The other checks, including the simulated held fence, remain mandatory.
      if (observeClosedIngressVeto(coordinator)?.send === false) { blocked++; return true; }
      return false;
    },
    async beforeChallenge() {
      const received = readOperationalIngressStaging(coordinator);
      remote = submitOperationalIngressStaging(receiver,'unsubscribe',Buffer.from('synthetic-token'));
      stage = await received;
      assert.equal(takeOperationalIngressStagedBody(coordinator,stage).kind,'unsubscribe');
    },
  };
  const active = await start(t,options);
  assert.equal((await active.post()).status,503);
  assert.ok(blocked > 0);
  assert.equal(active.commands.length,0);
  assert.equal(active.read().attempts[0].state,'uncertain');
  await finishOperationalIngressStagingClosed(coordinator,stage);
  assert.deepEqual(await remote,{staged:true,httpStatus:503,ack:false,deletePermitted:false,send:false});
  assert.deepEqual(observeClosedIngressVeto(coordinator),veto);

  // Independent fresh MAIN fixture excludes the previous uncertain attempt
  // as a reason for refusal. The ingress channel itself stays the same.
  blocked = 0;
  const fresh = await start(t,options);
  assert.equal((await fresh.post()).status,503);
  assert.ok(blocked > 0);
  assert.equal(fresh.commands.length,0);
  assert.equal(fresh.f.calls.includes('reserve'),false);
  assert.deepEqual(fresh.read().jobs,[]);
  closeOperationalIngressChannel(coordinator);
  assert.throws(() => observeClosedIngressVeto(coordinator));
  console.log('FD32 veto verified');
});

test('durable ingress veto and owner challenge share one installation lock',linux,async t => {
  const {exerciseIngressFence} = await import('./helpers/ingress-consent-fence-fixture.mjs');
  await exerciseIngressFence(t,start);
});

test('serialized ingress notice and synthetic provider start',linux,async t => {
  const {exerciseSupervisorOrder} = await import('./helpers/ingress-consent-fence-fixture.mjs');
  await exerciseSupervisorOrder(t,start);
});
