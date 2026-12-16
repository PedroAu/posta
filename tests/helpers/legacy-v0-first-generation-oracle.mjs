// Independent AC4 wire check over an actual synthetic ceremony. Reconstruct
// the signed bytes from the pinned roles and the files, without importing
// any encoder, verifier, or checkpoint implementation from the ceremony.
import assert from 'node:assert/strict';
import {createHash,createHmac,createPublicKey,verify} from 'node:crypto';
import {lstatSync,readFileSync} from 'node:fs';
import {describeMainReceiptMigrationPlan} from '../../scripts/main-checkpoint-receipt-migration-plan.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const encode = (...fields) => {
  for (const field of fields) {
    assert.equal(typeof field,'string');
    assert.ok(field.length>0 && Buffer.byteLength(field,'utf8')===field.length);
  }
  return '[' + fields.map(field=>JSON.stringify(field)).join(',') + ']\n';
};
function signed(pin,bytes,signature) {
  const key=createPublicKey({key:Buffer.from(pin,'hex'),format:'der',type:'spki'});
  assert.equal(key.asymmetricKeyType,'ed25519');
  assert.match(signature,/^[0-9a-f]{128}$/);
  assert.ok(verify(null,Buffer.from(bytes),key,Buffer.from(signature,'hex')));
  return hash(encode(bytes,signature));
}

export function auditFirstGeneration({packet,pins,key,path,proof}) {
  const {custodian:c,witness:w,owner:o,authority:a,slot,observed}=pins;
  assert.equal(new Set([c,w,o,a]).size,4);
  const source=JSON.parse(observed);
  assert.equal(source[0],'POSTA_TEST_V0_CUT_V1');
  assert.equal(source[1],slot);
  assert.equal(packet.request.body,observed);
  const cut=signed(c,observed,packet.request.signature);
  const witness=encode('POSTA_TEST_V0_REVIEW_WITNESS_V1',slot,'EMPTY_REVIEW_SLOT_0','RECORDED_1',cut,hash(c),hash(w),'PENDING_OWNER');
  assert.equal(packet.review.body,witness);
  const review=signed(w,witness,packet.review.signature);
  const identity=['synthetic-first-generation','synthetic-tenant','main',packet.identity[3],packet.identity[4],'lab-v0-1'];
  assert.deepEqual(packet.identity,identity);
  const plan=describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018',targetSchemaVersion:'0019'}).planSha256;
  const common=[slot,source[2],cut,review,source[12],hash(c),hash(w),hash(o),hash(a),...identity,plan];
  const owner=encode('POSTA_TEST_V0_OWNER_V1',...common,'HISTORY_NOT_AUTHENTICATED','LAB_BASELINE_ONLY');
  const u=signed(o,owner,packet.ownerSignature);
  const intent=encode('POSTA_TEST_V0_INTENT_V1',...common,u,hash(key));
  const t=signed(c,intent,packet.intentSignature);
  assert.equal(t,packet.t);
  const root=packet.genesis.snapshot;
  const g=encode('POSTA_TEST_V0_GENESIS_V1',...identity,t,'0018','0','1',root);
  const commitment=createHmac('sha256',key).update(g).digest('hex');
  assert.deepEqual(packet.genesis,{position:'0',version:'1',commitment,snapshot:root});
  const {dev,ino,size}=lstatSync(path,{bigint:true});
  const file=encode('POSTA_TEST_V0_FILE_V1',...identity,t,commitment,root,String(dev),String(ino),String(size),hash(readFileSync(path)));
  const f=signed(c,file,packet.fileSignature);
  assert.equal(packet.f,f);
  const status=encode('POSTA_TEST_V0_CURRENT_V1',...identity.slice(0,3),proof.nonce,'2','BOUND',t,f);
  signed(a,status,proof.signature);
  for(const altered of [owner.slice(0,-1),owner+'\n',owner.slice(0,-2)+',"extra"]\n',owner.replace('LAB_BASELINE_ONLY','OTHER'),owner.replace('synthetic-tenant','another')]){
    assert.throws(()=>signed(o,altered,packet.ownerSignature));
  }
}
