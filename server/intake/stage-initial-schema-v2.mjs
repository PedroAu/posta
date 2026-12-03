import {createHash} from 'node:crypto';
import {mainCheckpointMigrationCatalogue} from './main-checkpoint-migration-catalogue.mjs';
import {STAGE_INITIAL_SCHEMA_TABLES,STAGE_INITIAL_SCHEMA_DIGESTS} from './stage-initial-schema-compiled.mjs';
import {supportsStageRevisionIdentitySchemaV2} from './stage-revision-identity-schema-v2.mjs';
const tables=new Set(STAGE_INITIAL_SCHEMA_TABLES),digests=new Set(Object.values(STAGE_INITIAL_SCHEMA_DIGESTS));
const captureNames=new Set(STAGE_INITIAL_SCHEMA_TABLES.flatMap(table=>['insert','update','delete'].map(kind=>`posta_v2_capture_${kind}_${table}`)));
export function supportsStageInitialSchemaV2(db){
 if(supportsStageRevisionIdentitySchemaV2(db))return true;
 const actual=mainCheckpointMigrationCatalogue(db).filter(row=>tables.has(row.table)&&!captureNames.has(row.name));
 return digests.has(createHash('sha256').update(JSON.stringify(actual)).digest('hex'));
}
export function assertStageInitialSchemaV2(db){if(!supportsStageInitialSchemaV2(db))throw new Error('Initial write schema unavailable.');return true;}
