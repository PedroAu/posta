import test from 'node:test';import assert from 'node:assert/strict';
import {createSnsNotificationVerifier,verifySnsNotificationBody,closeSnsNotificationVerifier} from '../server/intake/sns-notification-verifier.mjs';
import {createSnsVerifierWithTransport,InvalidSnsMessageError} from '../server/sns-verifier-core.mjs';
import {InvalidSnsMessageError as LegacyError} from '../server/ses-events.mjs';
import {syntheticSnsSignature} from './helpers/synthetic-sns-signature.mjs';
const fixture=syntheticSnsSignature();
const create=fetchCertificate=>createSnsNotificationVerifier({...fixture,fetchCertificate:fetchCertificate??(async()=>new Response(fixture.certificate))});
test('transport-explicit verifier preserves legacy error identity, RSA v1/v2 and exact signed strings',async()=>{
 assert.equal(InvalidSnsMessageError,LegacyError);assert.throws(()=>createSnsVerifierWithTransport({topicArn:fixture.topicArn,region:fixture.region}));
 const verifier=create();try{
  assert.deepEqual(Object.keys(verifier),[]);
  for(const version of ['1','2']){const input=fixture.envelope(version,'{ "data": "á😀", "space":  1 }');const result=await verifySnsNotificationBody(verifier,Buffer.from(JSON.stringify(input)));assert.deepEqual(result.envelope,input);assert.equal(Object.isFrozen(result.envelope),true);assert.equal(JSON.parse(result.evidence).envelope.Message,input.Message);}
  await assert.rejects(verifySnsNotificationBody({},Buffer.from('{}')));
 }finally{closeSnsNotificationVerifier(verifier);}
});
test('partial, ambiguous, oversized and unsigned envelopes do not reach certificate transport',async()=>{
 let calls=0;const verifier=create(async()=>{calls++;return new Response(fixture.certificate);});
 try{
  const valid=JSON.stringify(fixture.envelope());
  for(const body of [Buffer.from(valid.slice(0,-1)),Buffer.from(valid.replace('"Type":','"Type":"Notification","Type":')),Buffer.from([255]),Buffer.alloc(2097153),Buffer.from('{}')])await assert.rejects(verifySnsNotificationBody(verifier,body),InvalidSnsMessageError);
  await assert.rejects(verifySnsNotificationBody(verifier,Buffer.from(JSON.stringify({...fixture.envelope(),Message:'x'.repeat(262145)}))),InvalidSnsMessageError);
  await assert.rejects(verifySnsNotificationBody(verifier,Buffer.from(JSON.stringify({...fixture.envelope(),Type:'SubscriptionConfirmation'}))),/confirmation unavailable/);
  assert.equal(calls,0);
  await assert.rejects(verifySnsNotificationBody(verifier,Buffer.from(JSON.stringify({...fixture.envelope(),Message:'tampered'}))),InvalidSnsMessageError);assert.equal(calls,1);
 }finally{closeSnsNotificationVerifier(verifier);}
});
test('owned signed snapshot survives input mutation and shutdown during certificate await invalidates completion',async()=>{
 let release;const gate=new Promise(resolve=>{release=resolve;});
 const verifier=create(async()=>{await gate;return new Response(fixture.certificate);});
 const envelope=fixture.envelope(),body=Buffer.from(JSON.stringify(envelope));
 const pending=verifySnsNotificationBody(verifier,body);body.fill(0);release();
 assert.deepEqual((await pending).envelope,envelope);closeSnsNotificationVerifier(verifier);
 let releaseClosed;const closed=create(async()=>{await new Promise(resolve=>{releaseClosed=resolve;});return new Response(fixture.certificate);});
 const pendingClosed=verifySnsNotificationBody(closed,Buffer.from(JSON.stringify(envelope)));await new Promise(resolve=>setImmediate(resolve));closeSnsNotificationVerifier(closed);releaseClosed();await assert.rejects(pendingClosed,/unavailable/);
});
