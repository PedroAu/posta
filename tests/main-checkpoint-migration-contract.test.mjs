import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash,createHmac,hkdfSync} from 'node:crypto';
import {canonicalMainCheckpointMigrationStatement,canonicalMainCheckpointMigrationLink,canonicalMainCheckpointMigrationSeal,parseMainCheckpointMigrationLink,parseMainCheckpointMigrationSeal,verifyMainCheckpointMigrationMacs} from '../server/intake/main-checkpoint-migration-contract.mjs';
const sha=value=>createHash('sha256').update(value).digest('hex');
const frame=values=>Buffer.concat(values.flatMap(value=>{const data=Buffer.from(value),size=Buffer.alloc(4);size.writeUInt32BE(data.length);return[size,data];}));
function fixture(){
 const sourceKey=Buffer.alloc(32,7),targetKey=Buffer.alloc(32,8),h='a'.repeat(64);
 const statement={installationId:'installation',tenantId:'tenant',storeId:'main',sourceGenerationId:'old',sourceEpochId:'old-epoch',sourcePolicyVersion:'old-policy',sourceArtifactSha256:h,sourceManifestSha256:h,sourceHead:{position:'4',version:'12',commitment:h,snapshot:h},targetGenerationId:'new',targetEpochId:'new-epoch',targetPolicyVersion:'new-policy',targetMainDev:'1',targetMainIno:'2',targetIntegrityKeySha256:sha(targetKey),targetGenesis:{position:'0',version:'0',commitment:h,snapshot:'b'.repeat(64)},targetSchemaHash:h,targetIndexCatalogHash:h,targetGenesisRoot:'b'.repeat(64),handoverSha256:h,authorityFinalizationSha256:h};
 const sign=(key,purpose,side,payload)=>{
  const info=frame(['posta/main-checkpoint/migration-material/v1',purpose,side,statement.installationId,statement.tenantId,statement.storeId,statement.sourceGenerationId,statement.sourceEpochId,statement.sourcePolicyVersion,statement.targetGenerationId,statement.targetEpochId,statement.targetPolicyVersion]);
  const derived=hkdfSync('sha256',key,Buffer.alloc(0),info,32);
  return createHmac('sha256',derived).update(frame(['posta/main-checkpoint/migration-material/mac/v1',purpose,side,payload])).digest('hex');
 };
 const body=canonicalMainCheckpointMigrationStatement(statement);
 const link={protocol:'POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1',statement,sourceMac:sign(sourceKey,'link','source',body),targetMac:sign(targetKey,'link','target',body)};
 const linkBytes=canonicalMainCheckpointMigrationLink(link);
 const sealStatement={protocol:'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1',migrationLinkSha256:sha(linkBytes),targetGenesisRoot:statement.targetGenesisRoot,targetSchemaHash:statement.targetSchemaHash,targetIndexCatalogHash:statement.targetIndexCatalogHash,rebuildEvidenceSha256:h};
 const seal={...sealStatement,sealMac:sign(targetKey,'seal','target',Buffer.from(JSON.stringify(sealStatement)+'\n'))};
 return{sourceKey,targetKey,link,seal,linkBytes,sealBytes:canonicalMainCheckpointMigrationSeal(seal)};
}
test('canonical dual-MAC migration preserves distinct V1/V2 commitments and grants no admission',()=>{
 const f=fixture();const verified=verifyMainCheckpointMigrationMacs(f);
 assert.notEqual(verified.link.statement.sourceHead.snapshot,verified.link.statement.targetGenesisRoot);
 assert.equal(verified.admission,false);assert.equal(verified.send,false);
 assert.deepEqual(parseMainCheckpointMigrationLink(f.linkBytes),f.link);assert.deepEqual(parseMainCheckpointMigrationSeal(f.sealBytes),f.seal);
});
test('migration rejects swapped keys, changed source, seal linkage, destination inode or target root',()=>{
 for(const mutate of [
  f=>({...f,sourceKey:f.targetKey}),f=>({...f,targetKey:f.sourceKey}),
  f=>({...f,linkBytes:canonicalMainCheckpointMigrationLink({...f.link,statement:{...f.link.statement,targetMainIno:'3'}})}),
  f=>({...f,linkBytes:canonicalMainCheckpointMigrationLink({...f.link,statement:{...f.link.statement,sourceArtifactSha256:'c'.repeat(64)}})}),
  f=>({...f,sealBytes:canonicalMainCheckpointMigrationSeal({...f.seal,migrationLinkSha256:'c'.repeat(64)})}),
  f=>({...f,sealBytes:canonicalMainCheckpointMigrationSeal({...f.seal,targetGenesisRoot:'c'.repeat(64)})}),
 ])assert.throws(()=>verifyMainCheckpointMigrationMacs(mutate(fixture())));
});
test('migration bytes reject duplicate keys, extras, invalid decimals, mixed representation and noncanonical order',()=>{
 const f=fixture();
 for(const input of [Buffer.from(JSON.stringify(f.link)),Buffer.from('\n'+f.linkBytes),Buffer.from(f.linkBytes.toString().replace('"sourceMac":','"sourceMac":"'+'0'.repeat(64)+'","sourceMac":')),Buffer.from(JSON.stringify({...f.link,extra:true})+'\n'),Buffer.from(JSON.stringify({statement:f.link.statement,protocol:f.link.protocol,sourceMac:f.link.sourceMac,targetMac:f.link.targetMac})+'\n')])assert.throws(()=>parseMainCheckpointMigrationLink(input));
 for(const statement of [{...f.link.statement,targetMainIno:'02'},{...f.link.statement,targetMainIno:2},{...f.link.statement,targetGenerationId:'old'},{...f.link.statement,targetGenesisRoot:'c'.repeat(64)}])assert.throws(()=>canonicalMainCheckpointMigrationStatement(statement));
});
