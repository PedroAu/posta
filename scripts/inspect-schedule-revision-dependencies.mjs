// Diagnostic, build-time only. EXPLAIN includes both lazy CASE branches;
// its presence graph is conservative, never a readset/admission certificate.
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {mainCheckpointMigrationCatalogue} from '../server/intake/main-checkpoint-migration-catalogue.mjs';
import {STAGE_INITIAL_WRITE_SQL} from '../server/intake/stage-initial-write-v2.mjs';
import {STAGE_BATCH_WRITE_SQL} from '../server/intake/stage-batch-write-v2.mjs';

const quote=name=>'"'+name.replaceAll('"','""')+'"';
export async function inspectScheduleRevisionDependencies(){
 const db=new DatabaseSync(':memory:');
 try{
  db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
  for(const migration of (await loadMigrations()).filter(row=>row.id<='0017')){migration.up(db);migration.validateSchema(db);}
  const objects=db.prepare("SELECT type,name,tbl_name,rootpage,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name").all();
  const roots=new Map(db.prepare('SELECT name,tbl_name,rootpage FROM sqlite_schema WHERE rootpage>0').all().map(row=>[row.rootpage,row]));
  const fks=objects.filter(row=>row.type==='table').flatMap(row=>db.prepare(`PRAGMA foreign_key_list(${quote(row.name)})`).all().map(fk=>({child:row.name,...fk})));
  const statements=[];
  for(const [phase,sqls]of Object.entries({initial:STAGE_INITIAL_WRITE_SQL,batch:STAGE_BATCH_WRITE_SQL}))for(const [name,sql]of Object.entries(sqls)){
   const opcodes=db.prepare('EXPLAIN '+sql).all(...Array((sql.match(/\?/g)??[]).length).fill(null));
   const accesses=opcodes.filter(row=>['OpenRead','OpenWrite','ReopenIdx'].includes(row.opcode)&&row.p3===0&&roots.has(row.p2)).map(row=>({opcode:row.opcode,object:roots.get(row.p2).name,table:roots.get(row.p2).tbl_name}));
   statements.push({phase,name,sql,opcodeCount:opcodes.length,triggerPrograms:[...new Set(opcodes.filter(row=>row.opcode==='Init'&&row.p4?.startsWith('-- TRIGGER ')).map(row=>row.p4.slice(11)))].sort(),accesses:[...new Map(accesses.map(row=>[JSON.stringify(row),row])).values()].sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))});
  }
  const touched=[...new Set(statements.flatMap(row=>row.accesses.map(access=>access.table)))].sort();
  return {protocol:'POSTA_SCHEDULE_REVISION_DEPENDENCY_INVENTORY_V1',schema:'0017',sqliteVersion:db.prepare('SELECT sqlite_version() AS version').get().version,schemaSha256:createHash('sha256').update(JSON.stringify(mainCheckpointMigrationCatalogue(db))).digest('hex'),admission:false,completeRuntimeReadset:false,limits:['EXPLAIN includes legacy and compact branches; no claim that every compiled branch executes.','Physical parent existence is not authentication of omitted columns.','No caller SQL or database input; canonical migrations only; no domain statements executed.'],statements,foreignKeys:fks,accessedTables:touched,revisionReferences:objects.filter(row=>row.sql?.includes('campaign_revisions')).map(({type,name,tbl_name,sql})=>({type,name,table:tbl_name,sql}))};
 }finally{db.close();}
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))process.stdout.write(JSON.stringify(await inspectScheduleRevisionDependencies(),null,2)+'\n');
