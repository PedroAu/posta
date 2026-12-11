// The entire canonical 0018 business catalogue is pinned. Runtime-owned
// checkpoint/journal objects are validated by their own gateway/verifier;
// extra triggers or indexes on those objects are not silently discarded.
import {createHash} from 'node:crypto';
import {mainCheckpointMigrationCatalogue} from './main-checkpoint-migration-catalogue.mjs';
import {FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from './operational-campaign-revision-fixture.mjs';
import {REVISION_IDENTITY_SCHEMA_PINS} from '../campaign-revision-identity-schema-compiled.mjs';
import {ROW_MULTISET_V2_SQL} from './persistent-row-multiset-v2.mjs';
import {ORDERED_INDEX_V2_SQL} from './ordered-index-v2.mjs';
import {MAIN_CAPTURE_TABLES_V2} from './main-checkpoint-v2-change-capture.mjs';
const own=new Set([...Object.keys(ROW_MULTISET_V2_SQL),...Object.keys(ORDERED_INDEX_V2_SQL),...Object.keys(MAIN_CAPTURE_TABLES_V2),'posta_freshness_head','posta_freshness_log']);
export function checkpointBusinessCatalogueHashV2(db){
 const catalogue=mainCheckpointMigrationCatalogue(db),capture=new Map();
 for(const row of catalogue)if(row.type==='table'&&!own.has(row.name))for(const kind of ['insert','update','delete'])capture.set(`posta_v2_capture_${kind}_${row.name}`,row.name);
 const business=catalogue.filter(row=>{
  if(row.type==='trigger'&&capture.get(row.name)===row.table)return false;
  if(own.has(row.table)&&((row.type==='table'&&row.name===row.table)||(row.type==='index'&&row.sql===null&&row.name.startsWith(`sqlite_autoindex_${row.table}_`))))return false;
  return true;
 });
 return createHash('sha256').update(JSON.stringify(business)).digest('hex');
}

export function supportsStageRevisionIdentitySchemaV2(db){return checkpointBusinessCatalogueHashV2(db)===REVISION_IDENTITY_SCHEMA_PINS.target;}


// Recognizing the content of a catalogue does not grant an operation profile.
export function classifyRevisionIdentityBusinessCatalogueV2(db) {
 const hash=checkpointBusinessCatalogueHashV2(db);
 if(hash===REVISION_IDENTITY_SCHEMA_PINS.source)return '0017';
 if(hash===REVISION_IDENTITY_SCHEMA_PINS.target)return '0018';
 if(hash===FIXTURE_REVISION_RECEIPT_SCHEMA_PIN)return '0019';
 return undefined;
}
