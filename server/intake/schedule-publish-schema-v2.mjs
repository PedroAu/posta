import {supportsStageRevisionIdentitySchemaV2} from './stage-revision-identity-schema-v2.mjs';
import {createHash} from 'node:crypto';
import {mainCheckpointMigrationCatalogue} from './main-checkpoint-migration-catalogue.mjs';
import {SCHEDULE_PUBLISH_SCHEMA_TABLES,SCHEDULE_PUBLISH_SCHEMA_SHA256} from './schedule-publish-schema-compiled.mjs';
const tables=new Set(SCHEDULE_PUBLISH_SCHEMA_TABLES);
const captureNames=new Set(SCHEDULE_PUBLISH_SCHEMA_TABLES.flatMap(table=>['insert','update','delete'].map(kind=>`posta_v2_capture_${kind}_${table}`)));
export function supportsSchedulePublishSchemaV2(db){
 if(supportsStageRevisionIdentitySchemaV2(db))return true;
 const actual=mainCheckpointMigrationCatalogue(db).filter(row=>tables.has(row.table)&&!captureNames.has(row.name));
 return createHash('sha256').update(JSON.stringify(actual)).digest('hex')===SCHEDULE_PUBLISH_SCHEMA_SHA256;
}
export function assertSchedulePublishSchemaV2(db){
 if(!supportsSchedulePublishSchemaV2(db))throw new Error('Schedule publish schema unavailable.');
 return true;
}
