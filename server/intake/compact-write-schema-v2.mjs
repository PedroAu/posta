// Fixed reviewed guard/FK/UNIQUE coverage. Schema pinning alone would permit
// an independently valid but unreviewed trigger in a newly selected generation.
import {COMPILED_MAIN_MIGRATIONS_V2} from './main-checkpoint-migration-compiled.mjs';
import {mainCheckpointMigrationCatalogue} from './main-checkpoint-migration-catalogue.mjs';
const tables=new Set(['campaign_revision_validations','campaign_revision_validation_pages','campaign_revision_validation_tip','campaign_revision_validation_active','campaign_schedule_validations']);
const captureNames=new Set([...tables].flatMap(table=>['insert','update','delete'].map(operation=>`posta_v2_capture_${operation}_${table}`)));
const expected=JSON.stringify(COMPILED_MAIN_MIGRATIONS_V2.schemas['0013'].filter(row=>tables.has(row.table)));
export function assertCompactWriteSchemaV2(db){
 const actual=mainCheckpointMigrationCatalogue(db).filter(row=>tables.has(row.table)&&!captureNames.has(row.name));
 if(JSON.stringify(actual)!==expected)throw new Error('Compact write schema unavailable.');
 return true;
}
