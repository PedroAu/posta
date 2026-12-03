// Closed-copy migration. Catalogue membership does not authorize an operational
// generation transition or select a new fast path in the coordinator.
import {createHash} from 'node:crypto';
import {mainCheckpointMigrationCatalogue} from '../intake/main-checkpoint-migration-catalogue.mjs';
import {REVISION_IDENTITY_SCHEMA_PINS} from '../campaign-revision-identity-schema-compiled.mjs';
import {installRevisionIdentitySchema} from '../campaign-revision-identity-schema.mjs';
import {auditCampaignRevisionIdentities} from '../campaign-revision-identity-audit.mjs';
const assertSchema=(db,expected)=>{
 const actual=createHash('sha256').update(JSON.stringify(mainCheckpointMigrationCatalogue(db))).digest('hex');
 if(actual!==expected)throw new Error('Schema incompatível com transição de identidade0018.');
};
function preflight(db){
 assertSchema(db,REVISION_IDENTITY_SCHEMA_PINS.source);
 if(db.prepare('PRAGMA foreign_keys').get().foreign_keys!==1||db.prepare('PRAGMA recursive_triggers').get().recursive_triggers!==1)throw new Error('Guarda SQLite de migração indisponível.');
 for(const table of ['campaign_schedule_stage_scope','campaign_schedule_publish_scope'])if(db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get())throw new Error('Escopo transitório exige reconciliação.');
 if(db.prepare('PRAGMA foreign_key_check').get())throw new Error('Vínculo histórico requer reconciliação.');
}
export default {
 id:'0018',name:'campaign-revision-identity',description:'Identidade referencial tipada e finalidade compacta auditada, sem alterar revisões históricas.',reversible:false,
 preflight,
 up(db){
  if(db.isTransaction!==true)throw new Error('Transação de migração obrigatória.');
  preflight(db);db.exec('SAVEPOINT posta_revision_identity_migration');
  try{
   installRevisionIdentitySchema(db);assertSchema(db,REVISION_IDENTITY_SCHEMA_PINS.target);auditCampaignRevisionIdentities(db);
   if(db.prepare('PRAGMA foreign_key_check').get())throw new Error('Migração alterou vínculo histórico.');
   db.exec('RELEASE posta_revision_identity_migration');
  }catch(error){db.exec('ROLLBACK TO posta_revision_identity_migration; RELEASE posta_revision_identity_migration');throw error;}
 },
 validateSchema(db){assertSchema(db,REVISION_IDENTITY_SCHEMA_PINS.target);},
};
