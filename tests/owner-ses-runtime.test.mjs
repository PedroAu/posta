import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {STSClient} from '@aws-sdk/client-sts';
import {SESv2Client} from '@aws-sdk/client-sesv2';
import {runOwnerSesRuntime} from '../scripts/owner-ses-runtime.mjs';
import {captureOwnerSesConfig,captureOwnerSesJob} from '../server/intake/owner-ses-contract.mjs';
import {loadOwnerSesMaterial} from '../server/intake/operational-owner-ses-material.mjs';
import {createOwnerSesChannelFixture} from '../server/intake/operational-owner-ses-channel.mjs';
import {singleAttemptRetryStrategy} from '../server/intake/single-attempt-retry.mjs';

const saved = {NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE,AWS_LAMBDA_FUNCTION_NAME:process.env.AWS_LAMBDA_FUNCTION_NAME};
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

const accountId = '123456789012', region = 'us-east-2';
const topicArn = 'arn:aws:sns:'+region+':'+accountId+':Fixture';
const iam = 'arn:aws:iam::'+accountId+':role/';
const sender = 'sender@example.invalid', ownerEmail = 'owner@example.invalid';
const config = {
  protocol:'POSTA_OWNER_SES_CONFIG_V1',senderRoleArn:iam+'trusted/OwnerSender',
  diagnostics:{
    protocol:'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2',installationId:'fixture',generationId:'generation',
    epochId:'epoch',tenantId:'tenant',sender,region,accountId,roleArn:iam+'DiagnosticsReadOnly',
    identity:'example.invalid',configurationSet:'owner-test',topicArn,subscriptionArn:topicArn+':'+randomUUID(),
    appUrl:'https://posta.example.invalid',ownerEmail,sendEnabled:false,testEnabled:true,providerMode:'ses',
  },
};
const job = {
  id:randomUUID(),tenant:'tenant',campaign:'campaign',contact:'contact',email:ownerEmail,mode:'ses-test',status:'processing',
  token:'1'.repeat(64),html:'<p>Teste do proprietário</p>',subject:'[TESTE INTERNO] Curso',created:new Date().toISOString(),
  sender:JSON.stringify({name:'Empresa',address:sender}),reply_to:sender,
};
const attemptId = randomUUID();
const principal = {Account:accountId,Arn:'arn:aws:sts::'+accountId+':assumed-role/OwnerSender/test-session',$metadata:{httpStatusCode:200}};
const accepted = {MessageId:'synthetic-message', $metadata:{httpStatusCode:200}};
const rejected = {message:'owner SES service unavailable'};

function fixture(options = {}) {
  const credentials = {accessKeyId:'ASIA'+'A'.repeat(16),secretAccessKey:'A'.repeat(40),sessionToken:'temporaryToken',
    expiration:new Date(Date.now()+120000).toISOString(),...options.credentials};
  const controller = new AbortController(), calls = [], writes = [], destroyed = [], clients = [];
  let closed = 0;
  const received = Promise.withResolvers();
  const channel = createOwnerSesChannelFixture({role:'owner-ses',config,
    async read() {
      options.onRead?.(controller);
      if (options.refuse) {
        received.resolve();
        return {...writes[0],refused:true};
      }
      const request = {...writes[0],requestId:'3'.repeat(64),attemptId,job:{...job,...options.job}};
      const order = [...Object.keys(request),...Object.keys(request.job)].sort();
      const requestHash = createHash('sha256').update(JSON.stringify(request,order)).digest('hex');
      return {...request,requestHash};
    },
    async write(frame) {
      writes.push(frame);
      if ('providerId' in frame) {
        received.resolve(frame);
        if (!options.keepAlive) controller.abort();
      }
    }, close() { closed++; },
  });
  function client(service) {
    return config => {
      if (options.sdk) {
        const Driver = service === 'sts' ? STSClient : SESv2Client;
        return new Driver({...config,requestHandler:{
          async handle(request) {
            calls.push({service,request});
            const identity = '<GetCallerIdentityResponse xmlns="https://sts.amazonaws.com/doc/2011-06-15/">'+
              '<GetCallerIdentityResult><Arn>'+principal.Arn+'</Arn><Account>'+accountId+'</Account>'+
              '<UserId>fixture</UserId></GetCallerIdentityResult></GetCallerIdentityResponse>';
            const body = service === 'sts' ? identity : options.failSdk ? '{"message":"busy"}' : '{"MessageId":"synthetic-id"}';
            return {response:{
              statusCode:service==='ses' && options.failSdk ? 503 : 200,
              headers:{'content-type':service==='sts'?'text/xml':'application/json'},
              body:Readable.from([Buffer.from(body)]),
            }};
          },
        }});
      }
      clients.push({service,config});
      return {
        async send(command,metadata) {
          calls.push({service,command,metadata});
          if (service === 'sts') return options.principal ?? principal;
          if (options.throws) throw new Error('sensitive failure with temporaryToken');
          return options.response ?? accepted;
        },
        destroy() { destroyed.push(service); },
      };
    };
  }
  function run() {
    return runOwnerSesRuntime(channel,{config:options.policy ?? config,credentials},
      {createSts:client('sts'),createSes:client('ses')},controller.signal);
  }
  return {run,calls,writes,clients,destroyed,closed:()=>closed,received:received.promise,stop:()=>controller.abort()};
}

test('correlated refusal destroys SDK clients and pins the service without a send',async t => {
  const f = fixture({refuse:true});
  t.after(f.stop);
  const runtime = f.run();
  const rejectedRuntime = assert.rejects(runtime,rejected);
  await f.received;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.calls.map(call=>call.service),['sts']);
  assert.deepEqual(f.destroyed,['ses','sts']);
  assert.equal(f.writes.length,1);
  assert.equal(f.closed(),0);
  f.stop();
  await rejectedRuntime;
  assert.equal(f.closed(),1);
});

for (const throws of [false,true]) test('spent sender waits for shutdown after '+(throws?'uncertainty':'receipt'),async t => {
  const f = fixture({keepAlive:true,throws});
  t.after(f.stop);
  let done = false;
  const runtime = f.run().finally(()=>{ done = true; });
  const result = throws ? assert.rejects(runtime,rejected) : runtime;
  const frame = await f.received;
  assert.equal(frame.providerId,throws ? null : accepted.MessageId);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(f.destroyed,['ses','sts']);
  await assert.rejects(f.run(),rejected);
  assert.equal(done,false);
  assert.equal(f.closed(),0);
  assert.deepEqual(f.calls.map(call=>call.service),['sts','ses']);
  f.stop();
  await result;
  assert.equal(f.closed(),1);
});

test('sender validates its own role and delivers one correlated SES request without retries',async () => {
  const f = fixture();
  await f.run();
  assert.deepEqual(f.calls.map(({command}) => command.constructor.name),['GetCallerIdentityCommand','SendEmailCommand']);
  assert.deepEqual(f.destroyed,['ses','sts']);
  assert.equal(f.closed(),1);
  assert.equal(f.writes[1].providerId,accepted.MessageId);
  assert.doesNotMatch(JSON.stringify(f.writes),/temporaryToken|accessKeyId|owner@example|TESTE INTERNO/);
  for (const {service,config} of f.clients) {
    assert.equal(config.maxAttempts,1);
    assert.equal(config.retryStrategy,singleAttemptRetryStrategy);
    assert.equal(config.ignoreConfiguredEndpointUrls,true);
    assert.equal(config.region,region);
    assert.equal(config.endpoint,'https://'+(service === 'sts' ? 'sts' : 'email')+'.us-east-2.amazonaws.com');
    assert.equal((await config.credentials()).sessionToken,'temporaryToken');
  }
  assert.ok(f.calls.every(({metadata}) => metadata.abortSignal instanceof AbortSignal));
  const {input} = f.calls[1].command;
  assert.deepEqual(input.Destination,{ToAddresses:[ownerEmail]});
  assert.equal(input.FromEmailAddress,sender);
  assert.equal(input.ConfigurationSetName,config.diagnostics.configurationSet);
  assert.deepEqual(input.EmailTags,[{Name:'posta_job',Value:job.id},{Name:'posta_attempt',Value:attemptId}]);
  assert.equal(input.Content.Simple.Headers[0].Value,'<'+config.diagnostics.appUrl+'/u/'+job.token+'/one-click>');
  await assert.rejects(f.run(),rejected);
  assert.equal(f.calls.length,2);
});

test('role binding, mode, recipient, sender, tenant and input shape are fixed',() => {
  assert.throws(()=>loadOwnerSesMaterial());
  assert.throws(()=>loadOwnerSesMaterial({role:'owner-ses'}));
  for (const mutation of [
    {senderRoleArn:config.diagnostics.roleArn},{senderRoleArn:iam+'another/diagnosticsreadonly'},
    {senderRoleArn:iam.replace(accountId,'123456789013')+'OwnerSender'},
    {diagnostics:{...config.diagnostics,sendEnabled:true}},{diagnostics:{...config.diagnostics,testEnabled:false}},
    {endpoint:'https://unbound.example.invalid'},
  ]) assert.throws(()=>captureOwnerSesConfig({...config,...mutation}));
  for (const mutation of [
    {tenant:'other'},{mode:'ses'},{email:'somebody@example.invalid'},{to:[ownerEmail]},
    {bcc:'other@example.invalid'},{sender:'{"name":"other","address":"other@example.invalid"}'},
    {sender:'{"name":"name","address":"owner@example.invalid","address":"sender@example.invalid"}'},
    {subject:'missing prefix'},{subject:job.subject+'\r\nBcc:someone@example.invalid'},
    {token:'invalid'},{reply_to:'other@example.invalid\nrecipient@example.invalid'},
    {html:'x'.repeat(4*1024*1024+1)},
  ]) assert.throws(()=>captureOwnerSesJob({...job,...mutation},config));
});

test('missing or expired temporary credentials and mismatched bindings fail before STS',async () => {
  for (const options of [
    {credentials:{accessKeyId:'AKIA'+'A'.repeat(16)}},{credentials:{sessionToken:''}},
    {credentials:{expiration:new Date(Date.now()+3000).toISOString()}},
    {credentials:{expiration:'2020-01-01T00:00:00Z'}},{credentials:{endpoint:'invalid'}},
    {policy:{...config,senderRoleArn:iam+'OtherSender'}},
  ]) {
    const f = fixture(options);
    await assert.rejects(f.run(),rejected);
    assert.equal(f.clients.length,0);
    assert.equal(f.closed(),1);
  }
});

test('STS rejects diagnostic credentials, wrong account, malformed session and failed identity before SES',async () => {
  for (const mutation of [
    {Arn:principal.Arn.replace('OwnerSender','DiagnosticsReadOnly')},{Account:'999999999999'},
    {Arn:principal.Arn+'/extra'},{Arn:principal.Arn.replace('OwnerSender','OwnerSenderExtra')},
    {$metadata:{httpStatusCode:400}},
  ]) {
    const f = fixture({principal:{...principal,...mutation}});
    await assert.rejects(f.run(),rejected);
    assert.deepEqual(f.clients.map(row=>row.service),['sts']);
    assert.deepEqual(f.destroyed,['sts']);
    assert.deepEqual(f.writes,[]);
  }
});

test('no retry, success receipt or sensitive error after ambiguous SES response or cancellation',async () => {
  for (const options of [
    {throws:true},{response:{...accepted,MessageId:''}},{response:{...accepted,$metadata:{httpStatusCode:503}}},
    {onRead:controller=>controller.abort()},{job:{email:'unbound@example.invalid'}},
  ]) {
    const f = fixture(options);
    await assert.rejects(f.run(),rejected);
    assert.equal(f.calls.filter(row=>row.service==='ses').length, options.job || options.onRead ? 0 : 1);
    assert.equal(f.writes.length,options.job ? 1 : 2);
    if (f.writes[1]) assert.equal(f.writes[1].providerId,null);
    assert.equal(f.closed(),1);
    assert.deepEqual(f.destroyed,['ses','sts']);
  }
});


for (const failSdk of [false,true]) test('real SDK with in-memory HTTP respects one attempt on '+(failSdk?'503':'200'),async () => {
  const f = fixture({sdk:true,failSdk});
  if (failSdk) await assert.rejects(f.run(),rejected);
  else await f.run();
  assert.deepEqual(f.calls.map(call=>call.request.hostname),[
    'sts.us-east-2.amazonaws.com','email.us-east-2.amazonaws.com',
  ]);
  for (const {request} of f.calls) {
    assert.equal(request.method,'POST');
    assert.equal(request.protocol,'https:');
    assert.ok(request.headers.authorization.startsWith('AWS4-HMAC-SHA256 Credential=ASIA'));
    assert.equal(request.headers['x-amz-security-token'],'temporaryToken');
  }
  const sent = JSON.parse(new TextDecoder().decode(f.calls[1].request.body));
  assert.deepEqual(sent.Destination,{ToAddresses:[ownerEmail]});
  assert.equal(sent.ConfigurationSetName,config.diagnostics.configurationSet);
  assert.equal(sent.FromEmailAddress,sender);
  assert.equal(f.writes.length,2);
  assert.equal(f.writes[1].providerId,failSdk ? null : 'synthetic-id');
});
