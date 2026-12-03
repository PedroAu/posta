import {createHash} from 'node:crypto';
import {mainCheckpointMigrationCatalogue} from './main-checkpoint-migration-catalogue.mjs';
import {STAGE_BATCH_SCHEMA_TABLES,STAGE_BATCH_SCHEMA_SHA256} from './stage-batch-schema-compiled.mjs';
import {supportsStageRevisionIdentitySchemaV2} from './stage-revision-identity-schema-v2.mjs';
const tables=new Set(STAGE_BATCH_SCHEMA_TABLES);
const captureNames=new Set(STAGE_BATCH_SCHEMA_TABLES.flatMap(table=>['insert','update','delete'].map(kind=>`posta_v2_capture_${kind}_${table}`)));
export function supportsStageBatchWriteSchemaV2(db){
 if(supportsStageRevisionIdentitySchemaV2(db))return true;
 const actual=mainCheckpointMigrationCatalogue(db).filter(row=>tables.has(row.table)&&!captureNames.has(row.name));
 return createHash('sha256').update(JSON.stringify(actual)).digest('hex')===STAGE_BATCH_SCHEMA_SHA256;
}
export function assertStageBatchWriteSchemaV2(db){
 if(!supportsStageBatchWriteSchemaV2(db))throw new Error('Stage batch schema unavailable.');
 return true;
}
