import assert from 'node:assert/strict';import test from 'node:test';
import {createHash} from 'node:crypto';import {mkdtempSync,writeFileSync,chmodSync,renameSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {captureSnsCertificateConfig,encodeSnsCertificateFrame,decodeSnsCertificateFrame,assertSnsCertificateUrl} from '../server/intake/sns-certificate-contract.mjs';
import {createOperationalSnsCertificateMaterialFixture,assertOperationalSnsCertificateMaterial,closeOperationalSnsCertificateMaterial} from '../server/intake/operational-sns-certificate-material.mjs';
const config={protocol:'POSTA_SNS_CERTIFICATE_CONFIG_V1',installationId:'installation',tenantId:'tenant',storeId:'main',generationId:'generation',epochId:'epoch',policyVersion:'policy',region:'us-east-2',mainAnchorSha256:'a'.repeat(64)};
test('certificate request contract rejects endpoint substitutions and noncanonical config',()=>{
 const url='https://sns.us-east-2.amazonaws.com/SimpleNotificationService-test.pem';assert.equal(assertSnsCertificateUrl('us-east-2',url),url);
 for(const bad of [url+'?x=1',url+'#x',url.replace('https:','http:'),url.replace('.com/','.com:443/'),url.replace('.com/','.com.evil/'),url.replace('sns.','user@sns.'),url.replace('us-east-2','us-east-1'),url.replace('test.pem','../test.pem'),url.replace('test.pem','test%2epem'),url+'\n'])assert.throws(()=>assertSnsCertificateUrl('us-east-2',bad));
 assert.deepEqual({...captureSnsCertificateConfig(config)},config);assert.throws(()=>captureSnsCertificateConfig({...config,extra:true}));
 const raw=encodeSnsCertificateFrame(config,8192);assert.deepEqual(decodeSnsCertificateFrame(raw,8192),config);
 assert.throws(()=>decodeSnsCertificateFrame(Buffer.concat([raw,raw]),16384));assert.throws(()=>decodeSnsCertificateFrame(Buffer.from(raw.toString().replace('"region":','"region":"us-east-1","region":')),8192));
});
test('certificate credentials pin bytes, inode, ownership and permissions throughout their lifetime',()=>{
 const prior=process.env.NODE_ENV;process.env.NODE_ENV='test';
 try{
  for(const change of ['bytes','inode','mode','pin']){
   const directory=mkdtempSync(join(tmpdir(),'posta-cert-material-'));chmodSync(directory,0o700);let material;
   try{
    const raw=encodeSnsCertificateFrame(config,8192),path=join(directory,'posta-sns-certificate-config'),pin=join(directory,'posta-sns-certificate-config-sha256');
    writeFileSync(path,raw,{mode:0o400});writeFileSync(pin,createHash('sha256').update(raw).digest('hex')+'\n',{mode:0o400});
    material=createOperationalSnsCertificateMaterialFixture({directory,uid:process.getuid(),gid:process.getgid()});assert.deepEqual({...assertOperationalSnsCertificateMaterial(material)},config);assert.throws(()=>assertOperationalSnsCertificateMaterial({}));
    if(change==='mode')chmodSync(path,0o600);
    if(change==='bytes'){chmodSync(path,0o600);writeFileSync(path,Buffer.from(raw.toString().replace('us-east-2','us-east-1')));chmodSync(path,0o400);}
    if(change==='pin'){chmodSync(pin,0o600);writeFileSync(pin,'b'.repeat(64)+'\n');chmodSync(pin,0o400);}
    if(change==='inode'){writeFileSync(path+'.replacement',raw,{mode:0o400});renameSync(path+'.replacement',path);}
    assert.throws(()=>assertOperationalSnsCertificateMaterial(material));assert.throws(()=>assertOperationalSnsCertificateMaterial(material));
   }finally{if(material)closeOperationalSnsCertificateMaterial(material);rmSync(directory,{recursive:true,force:true});}
  }
 }finally{if(prior===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=prior;}
});
