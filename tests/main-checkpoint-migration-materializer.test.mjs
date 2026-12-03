import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, copyFileSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {loadMigrations} from '../server/migrations/runner.mjs';
import {describeMainCheckpointV2MigrationPlan,applyMainCheckpointV2MigrationPlan} from '../server/intake/main-checkpoint-v2-migration-plan.mjs';
import {parseMainCheckpointV2Anchor} from '../server/intake/main-checkpoint-v2-anchor.mjs';
import {openMainMigrationSourceForAnchor,verifyMainMigrationSourceLineage,auditMainMigrationSourceProjection,closeMainMigrationSource} from '../server/intake/operational-main-migration-source.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { prepareMainCheckpointV2Migration } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { materializeMainCheckpointMigration } from '../scripts/main-checkpoint-migration-materializer.mjs';
import { verifyMainCheckpointMigrationMacs } from '../server/intake/main-checkpoint-migration-contract.mjs';
import { mainCheckpointMigrationHandoverFixture } from './helpers/main-checkpoint-migration-fixture.mjs';

async function fixture({planned=false}={}) {
  const directory = mkdtempSync(join(tmpdir(), 'posta-migration-material-')), sourcePath = join(directory, 'source.sqlite'), targetPath = join(directory, 'target.sqlite');
  const sourceKey = Buffer.alloc(32, 19), targetKey = Buffer.alloc(32, 29);
  let held = true;
  const options = (db, next) => ({ db, installationId: 'installation', storeId: 'main', generationId: next ? 'new-generation' : 'old-generation', epochId: next ? 'new-epoch' : 'old-epoch', policyVersion: 'policy', integrityKey: next ? targetKey : sourceKey, assertFence: () => held, maxRows: 1000, maxBytes: 1000000 });
  let db = new DatabaseSync(sourcePath);
  let migrationPlanBytes;
  if(planned){
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN; CREATE TABLE schema_migrations(id TEXT PRIMARY KEY,name TEXT NOT NULL,checksum TEXT NOT NULL,applied_at TEXT NOT NULL,reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),description TEXT NOT NULL)');
    for(const m of (await loadMigrations()).filter(m=>m.id<='0010')){m.up(db);db.prepare('INSERT INTO schema_migrations VALUES(?,?,?,?,?,?)').run(m.id,m.name,m.checksum,'2026-12-01T00:00:00.000Z',m.reversible?1:0,m.description);}
    db.exec("INSERT INTO tenants VALUES('tenant','Tenant',0,'{}')");
    migrationPlanBytes=Buffer.from(JSON.stringify(describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:'0010',now:Date.parse('2026-12-02T00:00:00Z')}))+'\n');
  }else{
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN; CREATE TABLE contacts(id TEXT PRIMARY KEY,value BLOB); CREATE TABLE jobs(id TEXT PRIMARY KEY); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,UNIQUE(tenant,email)); CREATE TABLE intake_replay_applied(id TEXT); INSERT INTO contacts VALUES(NULL,x\'00ff\'),(NULL,x\'00ff\')');
  }
  db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
  const oldHead = { position: '0', version: '7', commitment: 'a'.repeat(64), snapshot: computeMainCommitment(options(db, false)).commitment };
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(oldHead)); db.exec('COMMIT'); db.close();
  copyFileSync(sourcePath, targetPath); db = new DatabaseSync(targetPath);
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
  if(planned)applyMainCheckpointV2MigrationPlan(db,JSON.parse(migrationPlanBytes),{assertFence:()=>held});
  const built = prepareMainCheckpointV2Migration({ source: options(db, false), target: options(db, true), expectedSourceCommitment: planned?computeMainCommitment(options(db,false)).commitment:oldHead.snapshot });
  const handover = mainCheckpointMigrationHandoverFixture({ oldHead, newRoot: built.root, targetKey });
  const genesis = handover.verifiedHandover.payload.newGenesis;
  db.exec('DELETE FROM posta_freshness_head');
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(genesis)); db.exec('COMMIT'); db.close();
  chmodSync(sourcePath, 0o444); chmodSync(targetPath, 0o444);
  const sourceDb = new DatabaseSync(sourcePath, { readOnly: true }), targetDb = new DatabaseSync(targetPath, { readOnly: true });
  for (const connection of [sourceDb, targetDb]) connection.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON');
  const sourceFd = openSync(sourcePath, 'r'), targetFd = openSync(targetPath, 'r');
  const config = { source: options(sourceDb, false), target: options(targetDb, true), sourceFd, targetFd, sourceGenesis: oldHead, maxJournalEntries: 50, migrationPlanBytes, targetAnchor: { installationId: 'installation', tenantId: 'tenant', storeId: 'main', generationId: 'new-generation', epochId: 'new-epoch', policyVersion: 'policy', mainPath: '/var/lib/posta-intake-coordinator/main.sqlite', maxRows: 1000, maxBytes: 1000000, maxJournalEntries: 50, ownerEmail: 'owner@example.invalid' }, ...handover };
  return { config, directory, sourcePath, targetPath, loseFence: () => { held = false; }, close() { sourceDb.close(); targetDb.close(); closeSync(sourceFd); closeSync(targetFd); rmSync(directory, { recursive: true, force: true }); } };
}
const linux = process.platform === 'linux';
test('physical source and target rebuild, journal, signed handover and dual MAC produce only prepared V3 bytes', { skip: !linux }, async () => {
  const f = await fixture();
  try {
    const before = readFileSync(f.sourcePath), result = await materializeMainCheckpointMigration(f.config);
    assert.equal(result.snapshotVerified, true); assert.equal(result.authorityCurrent, false); assert.equal(result.admission, false);
    const materials = result.materials, linkBytes = materials['link.json'], sealBytes = materials['seal.json'];
    const verified = verifyMainCheckpointMigrationMacs({ linkBytes, sealBytes, sourceKey: f.config.source.integrityKey, targetKey: f.config.target.integrityKey });
    assert.equal(verified.link.statement.sourceHead.snapshot, f.config.sourceGenesis.snapshot);
    assert.notEqual(verified.link.statement.sourceHead.snapshot, verified.link.statement.targetGenesisRoot);
    assert.deepEqual(readFileSync(f.sourcePath), before);
    const second = await materializeMainCheckpointMigration(f.config);
    for (const name of Object.keys(materials)) assert.deepEqual(second.materials[name], materials[name]);
    const publisher=fileURLToPath(new URL('../scripts/posta_main_checkpoint_publication.py',import.meta.url));
    const script='import base64,importlib.util,json,os,sys;s=importlib.util.spec_from_file_location("p",sys.argv[1]);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);fd=os.open(sys.argv[2],os.O_RDONLY|os.O_DIRECTORY);p=m.PreparedPublication(fd,os.getuid(),os.getgid());v=p.publish_materials({k:base64.b64decode(v) for k,v in json.load(sys.stdin).items()});p.close();os.close(fd);print(json.dumps(v))';
    const input=JSON.stringify(Object.fromEntries(Object.entries(materials).map(([name,raw])=>[name,raw.toString('base64')])));
    const selected=JSON.parse(execFileSync('python3',['-c',script,publisher,f.directory],{input,encoding:'utf8'}));
    assert.equal(selected.admission,false);assert.equal(selected.authorityCurrent,false);
    assert.notEqual(selected.files['source.sqlite'].ino,selected.files['target.sqlite'].ino);
    assert.deepEqual(JSON.parse(execFileSync('python3',['-c',script,publisher,f.directory],{input,encoding:'utf8'})),selected);

  } finally { f.close(); }
});
test('materializer refuses forged handover, historical divergence, source key, descriptor alias, mutable file, sidecar and fence loss', { skip: !linux }, async () => {
  const attacks = [
    f => { f.config.verifiedHandover = { ...f.config.verifiedHandover }; },
    f => { const value = JSON.parse(f.config.finalizationBytes); value.response.Responses[0] = {}; f.config.finalizationBytes = Buffer.from(JSON.stringify(value) + '\n'); },
    f => { f.config.source = { ...f.config.source, integrityKey: Buffer.alloc(32, 99) }; },
    f => { f.config.targetFd = f.config.sourceFd; },
    f => { chmodSync(f.sourcePath, 0o644); },
    f => { writeFileSync(f.sourcePath + '-wal', 'not integrated'); },
    f => f.loseFence(),
  ];
  for (const attack of attacks) {
    const f = await fixture();
    try { attack(f); await assert.rejects(materializeMainCheckpointMigration(f.config)); }
    finally { f.close(); }
  }
});

// Physical reader/provenance integration. Live authority and normal executor are
// tested separately by operational-main-v3-context; this prepares no admission.
test('planned 0010 to 0013 material binds plan bytes and the fixed source reader independently rebuilds them',{skip:!linux},async()=>{
 const f=await fixture({planned:true});let resource;
 const original={NODE_ENV:process.env.NODE_ENV,POSTA_TEST_SLICE:process.env.POSTA_TEST_SLICE};
 try{
  const sourceBefore=readFileSync(f.sourcePath),result=await materializeMainCheckpointMigration(f.config),materials=result.materials;
  assert.equal(result.admission,false);assert.equal(JSON.parse(materials['rebuild-evidence.json']).protocol,'POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2');
  assert.deepEqual(materials['migration-plan.json'],f.config.migrationPlanBytes);
  for(const [name,bytes]of Object.entries(materials))writeFileSync(join(f.directory,name),bytes,{mode:0o444});
  const credentialDirectory=join(f.directory,'credentials');mkdirSync(credentialDirectory,{mode:0o700});
  writeFileSync(join(credentialDirectory,'posta-intake-main-migration-source-key'),f.config.source.integrityKey,{mode:0o400});
  chmodSync(f.directory,0o550);process.env.NODE_ENV='test';process.env.POSTA_TEST_SLICE='1';
  const anchor=parseMainCheckpointV2Anchor(materials['anchor.json']),options={fixture:true,directory:f.directory,credentialDirectory,uid:process.getuid(),gid:process.getgid(),ownerUid:process.getuid(),maxRows:1000,maxBytes:1000000};
  resource=openMainMigrationSourceForAnchor(options,anchor);
  assert.throws(()=>auditMainMigrationSourceProjection(resource,f.config.target,anchor));
  verifyMainMigrationSourceLineage(resource,{anchor,targetKey:f.config.target.integrityKey,verifiedHandover:f.config.verifiedHandover});
  f.config.target.db.exec('BEGIN');
  const audit=auditMainMigrationSourceProjection(resource,f.config.target,anchor);f.config.target.db.exec('ROLLBACK');
  assert.equal(audit.sourceRebuildRoot,anchor.genesis.snapshot);assert.equal(audit.version,2);assert.deepEqual(readFileSync(f.sourcePath),sourceBefore);
  closeMainMigrationSource(resource);resource=null;
  // A different, valid plan is still not the plan committed by the seal.
  const planPath=join(f.directory,'migration-plan.json'),other=Buffer.from(JSON.stringify(describeMainCheckpointV2MigrationPlan({sourceSchemaVersion:'0010',now:Date.parse('2026-12-02T00:00:01Z')}))+'\n');
  chmodSync(planPath,0o644);writeFileSync(planPath,other);chmodSync(planPath,0o444);
  resource=openMainMigrationSourceForAnchor(options,anchor);
  assert.throws(()=>verifyMainMigrationSourceLineage(resource,{anchor,targetKey:f.config.target.integrityKey,verifiedHandover:f.config.verifiedHandover}));
 }finally{
  if(resource)closeMainMigrationSource(resource);chmodSync(f.directory,0o700);f.close();
  for(const [name,value]of Object.entries(original))if(value===undefined)delete process.env[name];else process.env[name]=value;
 }
});
