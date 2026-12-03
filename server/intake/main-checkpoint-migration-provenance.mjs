// Closed provenance checks. Host admission additionally requires fixed pinned
// credentials, physical exclusion, a full gateway audit and live authority.
import {createHash} from 'node:crypto';
import {describeMainCheckpointV2MigrationPlan} from './main-checkpoint-v2-migration-plan.mjs';
import {capturePlainData} from '../plain-data.mjs';
import {parseStrictJson} from './strict-json.mjs';
import {verifyMainCheckpointMigrationMacs} from './main-checkpoint-migration-contract.mjs';
import {assertOperationalAuthorityHandoverClosed} from './operational-authority-handover-closed-contract.mjs';
import {verifyOperationalAuthorityGenerationGenesisV2} from './operational-authority-generation-genesis-v2.mjs';
import {inspectOperationalAuthorityHandoverFinalizationV2Observation} from './operational-authority-handover-finalization-v2.mjs';
const hash=/^[a-f0-9]{64}$/,id=/^[A-Za-z0-9._-]{1,128}$/,decimal=/^(0|[1-9][0-9]{0,19})$/;
const fail=()=>{throw new Error('Main checkpoint migration provenance unavailable.');};
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const manifestFields=['protocol','installationId','tenantId','storeId','generationId','epochId','policyVersion','sourceArtifactSha256','sourceArtifactSize','sourceArtifactDev','sourceArtifactIno','sourceKeySha256','sourceHead','sourceSchemaSha256'];
const rebuildFields=['protocol','installationId','tenantId','storeId','sourceManifestSha256','sourceHead','targetGenerationId','targetEpochId','targetPolicyVersion','targetMainDev','targetMainIno','targetGenesisRoot','targetSchemaHash','targetIndexCatalogHash','sourceRebuildRoot','targetRebuildRoot'];
const headFields=['position','version','commitment','snapshot'];
function exact(value,fields){const captured=capturePlainData(value,fields);if(Object.keys(captured).length!==fields.length)fail();return Object.fromEntries(fields.map(name=>[name,captured[name]]));}
function uint64(value){return typeof value==='string' && decimal.test(value) && BigInt(value)<(1n<<64n);}
function strictHash(value){return typeof value==='string' && hash.test(value);}
function sorted(value){if(Array.isArray(value))return value.map(sorted);if(value && typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(key=>[key,sorted(value[key])]));return value;}
function canonical(input,parse){if(!Buffer.isBuffer(input) || input.length<2 || input.length>65536)fail();const value=parse(parseStrictJson(input,{maxBytes:65536,maxDepth:12}));if(!Buffer.from(JSON.stringify(value)+'\n').equals(input))fail();return Object.freeze(value);}
export function parseMainCheckpointSourceManifest(input){return canonical(input,value=>{
 const manifest=exact(value,manifestFields);manifest.sourceHead=exact(manifest.sourceHead,headFields);
 if(manifest.protocol!=='POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1' || manifest.storeId!=='main' || !['installationId','tenantId','generationId','epochId','policyVersion'].every(name=>typeof manifest[name]==='string' && id.test(manifest[name])) || !['sourceArtifactSha256','sourceKeySha256','sourceSchemaSha256'].every(name=>strictHash(manifest[name])) || !['sourceArtifactDev','sourceArtifactIno','sourceArtifactSize'].every(name=>uint64(manifest[name])) || manifest.sourceArtifactSize==='0' || !['position','version'].every(name=>uint64(manifest.sourceHead[name])) || !['commitment','snapshot'].every(name=>strictHash(manifest.sourceHead[name])))fail();return manifest;
});}
export function parseMainCheckpointRebuildEvidence(input){return canonical(input,value=>{
 const planned=value?.protocol==='POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2';
 const evidence=exact(value,planned?[...rebuildFields,'migrationPlanSha256']:rebuildFields);evidence.sourceHead=exact(evidence.sourceHead,headFields);
 const ids=['installationId','tenantId','targetGenerationId','targetEpochId','targetPolicyVersion'];
 const hashes=['sourceManifestSha256','targetGenesisRoot','targetSchemaHash','targetIndexCatalogHash','sourceRebuildRoot','targetRebuildRoot'];
 if((planned ? !strictHash(evidence.migrationPlanSha256) : evidence.protocol!=='POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V1') || evidence.storeId!=='main' || !ids.every(name=>typeof evidence[name]==='string' && id.test(evidence[name])) || !['targetMainDev','targetMainIno'].every(name=>uint64(evidence[name])) || !hashes.every(name=>strictHash(evidence[name])) || !['position','version'].every(name=>uint64(evidence.sourceHead[name])) || !['commitment','snapshot'].every(name=>strictHash(evidence.sourceHead[name])) || evidence.targetGenesisRoot!==evidence.sourceRebuildRoot || evidence.targetGenesisRoot!==evidence.targetRebuildRoot)fail();return evidence;
});}
// The byte hash in rebuild evidence includes LF; planSha256 is the plan's
// separate semantic digest. Re-derive every field from compiled migration code.
export function parseMainCheckpointMigrationPlan(input){return canonical(input,value=>{
 const expected=describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:value?.sourceSchemaVersion,now:value?.now});
 if(JSON.stringify(value)!==JSON.stringify(expected))fail();return expected;
});}
export function parseMainCheckpointFinalizationEvidence(input){return canonical(input,value=>{
 const evidence=exact(value,['protocol','handoverSha256','response']);
 if(evidence.protocol!=='POSTA_MAIN_CHECKPOINT_FINALIZATION_EVIDENCE_V1' || !strictHash(evidence.handoverSha256))fail();
 const response=exact(evidence.response,['$metadata','Responses']),metadata=exact(response.$metadata,['httpStatusCode']);
 if(metadata.httpStatusCode!==200 || !Array.isArray(response.Responses) || response.Responses.length<9 || response.Responses.length>10)fail();
 evidence.response={$metadata:metadata,Responses:response.Responses.map(row=>sorted(row))};return evidence;
});}
export function verifyMainCheckpointMigrationProvenance({anchor,linkBytes,sealBytes,sourceManifestBytes,rebuildBytes,finalizationBytes,migrationPlanBytes,sourceKey,targetKey,verifiedHandover}){
 const verified=verifyMainCheckpointMigrationMacs({linkBytes,sealBytes,sourceKey,targetKey}),s=verified.link.statement,seal=verified.seal;
 const source=parseMainCheckpointSourceManifest(sourceManifestBytes),rebuild=parseMainCheckpointRebuildEvidence(rebuildBytes),finalization=parseMainCheckpointFinalizationEvidence(finalizationBytes);
 if(rebuild.protocol==='POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2'){
  parseMainCheckpointMigrationPlan(migrationPlanBytes);if(digest(migrationPlanBytes)!==rebuild.migrationPlanSha256)fail();
 }else if(migrationPlanBytes!==undefined)fail();
 const handover=assertOperationalAuthorityHandoverClosed(verifiedHandover),p=handover.payload;
 if(!['POSTA_INTAKE_MAIN_ANCHOR_V3','POSTA_INTAKE_MAIN_ANCHOR_V4'].includes(anchor.protocol) || anchor.checkpoint.migrationLinkSha256!==digest(linkBytes) || anchor.checkpoint.migrationSealSha256!==digest(sealBytes) || s.sourceManifestSha256!==digest(sourceManifestBytes) || seal.rebuildEvidenceSha256!==digest(rebuildBytes) || s.authorityFinalizationSha256!==digest(finalizationBytes) || source.sourceKeySha256!==digest(sourceKey) || source.sourceArtifactSha256!==s.sourceArtifactSha256 || handover.digest!==s.handoverSha256 || finalization.handoverSha256!==handover.digest)fail();
 for(const name of ['installationId','tenantId','storeId'])if(source[name]!==s[name] || anchor[name]!==s[name] || rebuild[name]!==s[name])fail();
 for(const name of ['GenerationId','EpochId','PolicyVersion'])if(source[name[0].toLowerCase()+name.slice(1)]!==s['source'+name] || anchor[name[0].toLowerCase()+name.slice(1)]!==s['target'+name] || rebuild['target'+name]!==s['target'+name])fail();
 for(const name of headFields)if(source.sourceHead[name]!==s.sourceHead[name] || rebuild.sourceHead[name]!==s.sourceHead[name] || p.oldHead[name]!==s.sourceHead[name] || p.newGenesis[name]!==s.targetGenesis[name] || anchor.genesis[name]!==s.targetGenesis[name])fail();
 for(const [name,field] of [['targetMainDev','mainDev'],['targetMainIno','mainIno'],['targetIntegrityKeySha256','integrityKeySha256']])if(s[name]!==anchor[field])fail();
 for(const [name,field] of [['targetGenesisRoot','genesisRoot'],['targetSchemaHash','schemaHash'],['targetIndexCatalogHash','indexCatalogHash']])if(s[name]!==anchor.checkpoint[field] || rebuild[name]!==s[name])fail();
 if(p.installationId!==s.installationId || p.storeId!==s.storeId || p.oldGenerationId!==s.sourceGenerationId || p.oldEpochId!==s.sourceEpochId || p.newGenerationId!==s.targetGenerationId || p.newEpochId!==s.targetEpochId || rebuild.sourceManifestSha256!==s.sourceManifestSha256 || rebuild.targetMainDev!==s.targetMainDev || rebuild.targetMainIno!==s.targetMainIno)fail();
 verifyOperationalAuthorityGenerationGenesisV2(p,targetKey);
 if(inspectOperationalAuthorityHandoverFinalizationV2Observation(handover,finalization.response).finalized!==true)fail();
 return Object.freeze({statement:s,provenanceBound:true,snapshotVerified:false,authorityCurrent:false,admission:false,send:false});
}

// Shared by the root materializer and the fixed reader. Hash raw schema bytes
// with explicit SQLite types, so NULL and empty SQL remain distinct.
export function mainCheckpointSourceSchemaSha256(db){
 if(db?.isTransaction!==true)fail();
 const rows=db.prepare("SELECT typeof(type) type_type,hex(CAST(type AS BLOB)) type_bytes,typeof(name) name_type,hex(CAST(name AS BLOB)) name_bytes,typeof(tbl_name) table_type,hex(CAST(tbl_name AS BLOB)) table_bytes,typeof(sql) sql_type,hex(CAST(sql AS BLOB)) sql_bytes FROM main.sqlite_schema ORDER BY CAST(type AS BLOB),CAST(name AS BLOB),CAST(tbl_name AS BLOB),CAST(sql AS BLOB)").all();
 return digest(Buffer.from('posta/main-checkpoint/source-schema/v1\n'+JSON.stringify(rows)+'\n'));
}
