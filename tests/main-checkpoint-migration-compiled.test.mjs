import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {buildCompiledMainMigrationPlan} from '../scripts/compile-main-checkpoint-migration-plan.mjs';
import {COMPILED_MAIN_MIGRATIONS_V2,COMPILED_MAIN_MIGRATIONS_V2_SHA256} from '../server/intake/main-checkpoint-migration-compiled.mjs';
import {mainCheckpointMigrationCatalogue} from '../server/intake/main-checkpoint-migration-catalogue.mjs';
import {loadMigrations} from '../server/migrations/runner.mjs';
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
test('compiled runtime bytes regenerate exactly from pinned canonical migrations',async()=>{
 const built=await buildCompiledMainMigrationPlan();
 assert.equal(readFileSync(new URL('../server/intake/main-checkpoint-migration-compiled.mjs',import.meta.url),'utf8'),built.source);
 assert.deepEqual(built.body,COMPILED_MAIN_MIGRATIONS_V2);assert.equal(built.sha256,COMPILED_MAIN_MIGRATIONS_V2_SHA256);
 for(const [file,digest]of Object.entries(built.body.sources))assert.equal(sha(readFileSync(file)),digest,file);
 assert.equal(sha(JSON.stringify(COMPILED_MAIN_MIGRATIONS_V2)),COMPILED_MAIN_MIGRATIONS_V2_SHA256);
});
test('each compiled step preserves exact SQL, catalogue and nonempty legacy data of its canonical migration',async()=>{
 const migrations=(await loadMigrations()).filter(m=>m.id<='0013');
 const actual=new DatabaseSync(':memory:'),compiled=new DatabaseSync(':memory:');
 try{
  for(const db of [actual,compiled]){
   db.exec('PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
   for(const m of migrations.filter(m=>m.id<='0010'))m.up(db);
   db.exec("INSERT INTO tenants VALUES('tenant','Tenant',0,'{}')");
   const insert=db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
   insert.run(null,'tenant','legacy','one','legacy@example.invalid','queued','ses','html','subject','sender','reply','t1',null,null,'created');
   insert.run(null,'tenant','legacy','two','legacy@example.invalid','processing','ses','html','subject','sender','reply','t2',null,null,'created');
   insert.run(null,'tenant','legacy','three','legacy@example.invalid','accepted','local','html','subject','sender','reply','t3',null,null,'created');
  }
  assert.deepEqual(mainCheckpointMigrationCatalogue(actual),COMPILED_MAIN_MIGRATIONS_V2.schemas['0010']);
  for(const step of COMPILED_MAIN_MIGRATIONS_V2.steps){
   const canonical=migrations.find(m=>m.id===step.id),trace=[],exec=actual.exec;
   actual.exec=function(sql){trace.push(sql);return exec.call(this,sql);};
   try{canonical.up(actual);}finally{actual.exec=exec;}
   assert.deepEqual(trace,step.statements,step.id);
   for(const sql of step.statements)compiled.exec(sql);
   canonical.validateSchema(actual);canonical.validateSchema(compiled);
   assert.deepEqual(mainCheckpointMigrationCatalogue(compiled),COMPILED_MAIN_MIGRATIONS_V2.schemas[step.id]);
   for(const row of actual.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()){
    assert.match(row.name,/^[A-Za-z_][A-Za-z_0-9]*$/);
    assert.deepEqual(compiled.prepare(`SELECT * FROM "${row.name}"`).all(),actual.prepare(`SELECT * FROM "${row.name}"`).all(),row.name);
   }
  }
  assert.equal(compiled.prepare('SELECT pending_ses FROM campaign_queue_quota').get().pending_ses,2);
 }finally{actual.close();compiled.close();}
});
