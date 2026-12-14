// Standalone Linux fixture. No inherited coordinator context, session grant,
// database handle or connection to the old authority.
import assert from 'node:assert/strict';
import {createPublicKey} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {auditConfirmedApprovalAfterRestartFixture} from '../../scripts/main-checkpoint-receipt-fixture-activation.mjs';
import {describeMainReceiptMigrationPlan} from '../../scripts/main-checkpoint-receipt-migration-plan.mjs';
import {verifyOperationalAuthorityHandoverClosed} from '../../server/intake/operational-authority-handover-closed-contract.mjs';
import {parseStrictJson} from '../../server/intake/strict-json.mjs';
import {campaignRevisionFixtureEnabled} from '../../server/intake/operational-campaign-revision-fixture.mjs';

assert.ok(campaignRevisionFixtureEnabled());
const {prepared,directory,digest,request,leaseFd,evidenceFd,expected}=parseStrictJson(readFileSync(0));
const {payload,signature}=parseStrictJson(readFileSync(join(directory,'candidate-handover.json')));
const verifiedHandover=verifyOperationalAuthorityHandoverClosed({
  envelope:{payload,signature},publicKey:createPublicKey(prepared.publicKey),
  expectedDigest:prepared.binding.handoverSha256,
});
// These are the deterministic synthetic keys used by createMainV3Fixture
// and the compound review/approval migration. No credentials are exported.
const candidate={
  outputDirectory:directory,verifiedHandover,sourcePin:prepared.sourcePin,
  source:{...prepared.source,integrityKey:Buffer.alloc(32,19)},
  target:{...prepared.target,integrityKey:Buffer.alloc(32,58)},
  plan:describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018',targetSchemaVersion:'0019'}),
  evidence:parseStrictJson(readFileSync(join(directory,'candidate-evidence.json'))),
  assertFence:()=>true,
};
function verify(){
  const read=()=>auditConfirmedApprovalAfterRestartFixture({candidate,leaseFd,evidenceFd,digest,request});
  if(expected!==null){
    assert.throws(read,expected==='closed'?{message:'Ativação 0019 da fixture indisponível.'}:{status:expected});
    return;
  }
  const audit=read();
  assert.equal(audit.historicalOnly,true);
  assert.equal(audit.scopeAvailable,false);
  assert.equal(audit.admission,false);
  assert.equal(audit.send,false);
  process.stdout.write(JSON.stringify(audit.result));
}
try{verify();}finally{
  candidate.source.integrityKey.fill(0);
  candidate.target.integrityKey.fill(0);
}
