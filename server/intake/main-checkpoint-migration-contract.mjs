// Canonical migration material only. Valid bytes/MACs do not establish that a
// predecessor was contained, an independent rebuild ran or authority finalized.
// The private host loader must bind those proofs before admitting a context.
import {createHash,createHmac,hkdfSync,timingSafeEqual} from 'node:crypto';
import {capturePlainData} from '../plain-data.mjs';
import {parseStrictJson} from './strict-json.mjs';
const fail=()=>{throw new Error('Main checkpoint migration unavailable.');};
const hash=/^[a-f0-9]{64}$/,id=/^[A-Za-z0-9._-]{1,128}$/,decimal=/^(0|[1-9][0-9]{0,19})$/;
const headFields=['position','version','commitment','snapshot'];
const statementFields=['installationId','tenantId','storeId','sourceGenerationId','sourceEpochId','sourcePolicyVersion','sourceArtifactSha256','sourceManifestSha256','sourceHead','targetGenerationId','targetEpochId','targetPolicyVersion','targetMainDev','targetMainIno','targetIntegrityKeySha256','targetGenesis','targetSchemaHash','targetIndexCatalogHash','targetGenesisRoot','handoverSha256','authorityFinalizationSha256'];
const linkFields=['protocol','statement','sourceMac','targetMac'];
const sealFields=['protocol','migrationLinkSha256','targetGenesisRoot','targetSchemaHash','targetIndexCatalogHash','rebuildEvidenceSha256','sealMac'];
function exact(input,fields){const value=capturePlainData(input,fields);if(Object.keys(value).length!==fields.length)fail();return Object.fromEntries(fields.map(name=>[name,value[name]]));}
function uint64(value){return typeof value==='string' && decimal.test(value) && BigInt(value)<(1n<<64n);}
function head(input){const value=exact(input,headFields);if(!['position','version'].every(name=>uint64(value[name])) || !['commitment','snapshot'].every(name=>typeof value[name]==='string' && hash.test(value[name])))fail();return Object.freeze(value);}
export function captureMainCheckpointMigrationStatement(input){
 const value=exact(input,statementFields);
 const ids=['installationId','tenantId','sourceGenerationId','sourceEpochId','sourcePolicyVersion','targetGenerationId','targetEpochId','targetPolicyVersion'];
 const hashes=['sourceArtifactSha256','sourceManifestSha256','targetIntegrityKeySha256','targetSchemaHash','targetIndexCatalogHash','targetGenesisRoot','handoverSha256','authorityFinalizationSha256'];
 if(value.storeId!=='main' || !ids.every(name=>typeof value[name]==='string' && id.test(value[name])) || !hashes.every(name=>typeof value[name]==='string' && hash.test(value[name])) || !['targetMainDev','targetMainIno'].every(name=>uint64(value[name])) || value.sourceGenerationId===value.targetGenerationId)fail();
 value.sourceHead=head(value.sourceHead);value.targetGenesis=head(value.targetGenesis);
 if(value.targetGenesis.snapshot!==value.targetGenesisRoot)fail();
 return Object.freeze(value);
}
const bytes=value=>Buffer.from(JSON.stringify(value)+'\n');
function canonicalInput(input,parse){
 if(!Buffer.isBuffer(input) || input.length<2 || input.length>16384)fail();
 const value=parse(parseStrictJson(input,{maxBytes:16384,maxDepth:4}));
 if(!bytes(value).equals(input))fail();return value;
}
function link(input){const value=exact(input,linkFields);if(value.protocol!=='POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1' || !['sourceMac','targetMac'].every(name=>typeof value[name]==='string' && hash.test(value[name])))fail();value.statement=captureMainCheckpointMigrationStatement(value.statement);return Object.freeze(value);}
function seal(input){const value=exact(input,sealFields);if(value.protocol!=='POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1' || !sealFields.slice(1).every(name=>typeof value[name]==='string' && hash.test(value[name])))fail();return Object.freeze(value);}
export function parseMainCheckpointMigrationLink(input){try{return canonicalInput(input,link);}catch{fail();}}
export function parseMainCheckpointMigrationSeal(input){try{return canonicalInput(input,seal);}catch{fail();}}
export function canonicalMainCheckpointMigrationStatement(input){return bytes(captureMainCheckpointMigrationStatement(input));}
export function canonicalMainCheckpointMigrationLink(input){return bytes(link(input));}
export function canonicalMainCheckpointMigrationSeal(input){return bytes(seal(input));}
function frame(values){return Buffer.concat(values.flatMap(value=>{const data=Buffer.from(value),length=Buffer.alloc(4);length.writeUInt32BE(data.length);return[length,data];}));}
function keyFor(material,statement,purpose,side){
 if(!(material instanceof Uint8Array) || material.byteLength!==32)fail();
 const info=frame(['posta/main-checkpoint/migration-material/v1',purpose,side,statement.installationId,statement.tenantId,statement.storeId,statement.sourceGenerationId,statement.sourceEpochId,statement.sourcePolicyVersion,statement.targetGenerationId,statement.targetEpochId,statement.targetPolicyVersion]);
 return Buffer.from(hkdfSync('sha256',material,Buffer.alloc(0),info,32));
}
function mac(material,statement,purpose,side,payload){const key=keyFor(material,statement,purpose,side);try{return createHmac('sha256',key).update(frame(['posta/main-checkpoint/migration-material/mac/v1',purpose,side,payload])).digest();}finally{key.fill(0);}}
// Verification helper called only with keys owned by the fixed credential
// loader. It issues no reusable runtime capability and accepts no callbacks.
export function verifyMainCheckpointMigrationMacs({linkBytes,sealBytes,sourceKey,targetKey}){
 const capturedLink=parseMainCheckpointMigrationLink(linkBytes),capturedSeal=parseMainCheckpointMigrationSeal(sealBytes),statement=capturedLink.statement;
 if(capturedSeal.migrationLinkSha256!==createHash('sha256').update(linkBytes).digest('hex') || createHash('sha256').update(targetKey).digest('hex')!==statement.targetIntegrityKeySha256 || ['targetGenesisRoot','targetSchemaHash','targetIndexCatalogHash'].some(name=>capturedSeal[name]!==statement[name]))fail();
 const statementBytes=canonicalMainCheckpointMigrationStatement(statement);
 const sealStatement=Object.fromEntries(sealFields.filter(name=>name!=='sealMac').map(name=>[name,capturedSeal[name]]));
 if(!timingSafeEqual(mac(sourceKey,statement,'link','source',statementBytes),Buffer.from(capturedLink.sourceMac,'hex')) || !timingSafeEqual(mac(targetKey,statement,'link','target',statementBytes),Buffer.from(capturedLink.targetMac,'hex')) || !timingSafeEqual(mac(targetKey,statement,'seal','target',bytes(sealStatement)),Buffer.from(capturedSeal.sealMac,'hex')))fail();
 return Object.freeze({link:capturedLink,seal:capturedSeal,admission:false,send:false});
}
