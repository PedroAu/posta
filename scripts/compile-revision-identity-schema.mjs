import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {mainCheckpointMigrationCatalogue} from '../server/intake/main-checkpoint-migration-catalogue.mjs';
import {installRevisionIdentitySchema} from '../server/campaign-revision-identity-schema.mjs';
const digest=db=>createHash('sha256').update(JSON.stringify(mainCheckpointMigrationCatalogue(db))).digest('hex');
export async function compileRevisionIdentitySchema(){
 const db=new DatabaseSync(':memory:');try{
  db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
  for(const migration of (await loadMigrations()).filter(row=>row.id<='0017')){migration.up(db);migration.validateSchema(db);}
  const source=digest(db);installRevisionIdentitySchema(db);const target=digest(db);
  return '// Generated from canonical 0017 plus the exact identity/FK transition.\nexport const REVISION_IDENTITY_SCHEMA_PINS=Object.freeze('+JSON.stringify({source,target})+');\n';
 }finally{db.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const path=fileURLToPath(new URL('../server/campaign-revision-identity-schema-compiled.mjs',import.meta.url)),source=await compileRevisionIdentitySchema();
 if(process.argv.includes('--check')){if(readFileSync(path,'utf8')!==source)throw new Error('Catálogo de identidade divergente.');}else writeFileSync(path,source);
}
