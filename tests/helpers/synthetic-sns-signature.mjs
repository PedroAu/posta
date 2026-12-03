import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {sign} from 'node:crypto';
import {snsStringToSign} from '../../server/sns-verifier-core.mjs';
export function syntheticSnsSignature(topicArn='arn:aws:sns:us-east-2:123456789012:posta-test'){
 const dir=mkdtempSync(join(tmpdir(),'posta-sns-closed-'));
 try{
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-keyout',join(dir,'key.pem'),'-out',join(dir,'cert.pem'),'-days','1','-subj','/CN=sns.amazonaws.com'],{stdio:'ignore'});
  const certificate=readFileSync(join(dir,'cert.pem')),key=readFileSync(join(dir,'key.pem'));
  const region='us-east-2';
  return {certificate,topicArn,region,envelope(version='2',message='{"eventType":"Delivery"}'){
   const value={Type:'Notification',MessageId:'test-only-event',Timestamp:new Date().toISOString(),TopicArn:topicArn,Message:message,SignatureVersion:version,SigningCertURL:'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem'};
   value.Signature=sign(version==='2'?'RSA-SHA256':'RSA-SHA1',Buffer.from(snsStringToSign(value)),key).toString('base64');return value;
  }};
 }finally{rmSync(dir,{recursive:true});}
}
