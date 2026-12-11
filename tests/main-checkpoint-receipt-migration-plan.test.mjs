import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { describeMainReceiptMigrationPlan, proveMainReceiptMigrationCandidate } from '../scripts/main-checkpoint-receipt-migration-plan.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { deriveMainCheckpointV2Key, inspectMainCheckpointV2Catalogue, scanMainCheckpointV2Table } from '../server/intake/main-checkpoint-v2.mjs';
import { macV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/journal-schema.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { prepareMainCheckpointV2Migration } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { parseMainCheckpointAnchor } from '../server/intake/main-checkpoint-v2-anchor.mjs';
import { loadMigrations } from '../server/migrations/runner.mjs';
import { createMainV3Diagnostics, createMainV3Fixture, createMainV3Supervisor } from './helpers/operational-main-v3-fixture.mjs';
import { seedMigrationLedger } from './helpers/receipt-migration-fixture.mjs';

const versions = {sourceSchemaVersion:'0018',targetSchemaVersion:'0019'};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');


test('receipt migration plan is versioned separately from the legacy V1 transformation',()=>{
  const plan=describeMainReceiptMigrationPlan(versions);
  assert.equal(plan.protocol,'POSTA_MAIN_RECEIPT_MIGRATION_PLAN_V1');
  assert.equal(plan.sourceCheckpointVersion,2);
  assert.equal(plan.targetCheckpointVersion,2);
  assert.notEqual(plan.sourceBusinessCatalogue,plan.targetBusinessCatalogue);
  assert.deepEqual(describeMainReceiptMigrationPlan({...versions}),plan);
  for(const input of [
    {...versions,sourceSchemaVersion:'0017'},
    {...versions,sourceSchemaVersion:'0019'},
    {...versions,targetSchemaVersion:'0013'},
    {...versions,protocol:'POSTA_MAIN_MIGRATION_PLAN_V2'},
  ])assert.throws(()=>describeMainReceiptMigrationPlan(input));
});

test('authenticated 0018 V2 head projects an independently reconstructed 0019 candidate without writing the source', {skip:process.platform!=='linux'}, async t=>{
  const saved=Object.fromEntries(['NODE_ENV','POSTA_TEST_SLICE','AWS_LAMBDA_FUNCTION_NAME'].map(name=>[name,process.env[name]]));
  t.after(()=>{for(const [key,value] of Object.entries(saved)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
  const migrations=await loadMigrations();
  assert.equal(migrations.at(-1).id,'0018');
  const fixture=await createMainV3Fixture({staging:true,compact:true,runtimeStatus:true,reviewedBatchSchema:true,queueControls:true,revisionIdentity:true,
    beforeSeal(db){
      seedMigrationLedger(db,migrations);
      db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run('fixture-typed-bytes',Buffer.from([0,255,128]));
    },
  });
  t.after(()=>fixture.close());
  const context=await fixture.load(),session=createMainV3Supervisor(context,'normal',true),diagnostics=createMainV3Diagnostics(context);
  try{
    const committed=await executeOperationalScheduleTick(context,session,diagnostics.channel,diagnostics.config);
    assert.equal(committed.value.step,'compact-start');
    assert.equal(context.status().headPosition,'1');
  }finally{
    closeProviderDiagnosticsChannel(diagnostics.channel);
    closeOperationalSupervisorSession(session);
    context.close();
  }

  const db=new DatabaseSync(fixture.mainPath,{readOnly:true});
  const anchor=parseMainCheckpointAnchor(readFileSync(join(fixture.credentialDirectory,'posta-intake-main-anchor')));
  const sourceKey=readFileSync(join(fixture.credentialDirectory,'posta-intake-main-integrity-key')),targetKey=Buffer.alloc(32,43);
  t.after(()=>{db.close();sourceKey.fill(0);targetKey.fill(0);});
  const sourceFields=['installationId','tenantId','storeId','generationId','epochId','policyVersion','maxRows','maxBytes','maxJournalEntries','genesis'];
  const source={...Object.fromEntries(sourceFields.map(key=>[key,anchor[key]])),db,integrityKey:sourceKey,assertFence:()=>true};
  const target={installationId:anchor.installationId,tenantId:anchor.tenantId,storeId:'main',
    generationId:'fixture-receipt-generation',epochId:'fixture-receipt-epoch',policyVersion:anchor.policyVersion,
    maxRows:anchor.maxRows,maxBytes:anchor.maxBytes,integrityKey:targetKey};
  const expectedHead={...db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get()};
  assert.equal(expectedHead.position,'1');
  const originalFile=hash(readFileSync(fixture.mainPath)),plan=describeMainReceiptMigrationPlan(versions);
  const input={source,target,expectedHead,plan};
  const evidence=await proveMainReceiptMigrationCandidate(input);
  assert.equal(evidence.protocol,'POSTA_MAIN_RECEIPT_MIGRATION_EVIDENCE_V1');
  assert.equal(evidence.planSha256,plan.planSha256);
  assert.deepEqual(evidence.source.head,expectedHead);
  assert.equal(evidence.source.schemaHash,anchor.checkpoint.schemaHash);
  assert.equal(evidence.source.indexCatalogHash,anchor.checkpoint.indexCatalogHash);
  assert.equal(evidence.target.receiptCount,0);
  for(const flag of ['authorityVerified','activationPermitted'])assert.equal(evidence[flag],false);
  assert.equal(evidence.candidateOnly,true);
  assert.notEqual(evidence.target.projectedRoot,expectedHead.snapshot);
  assert.notEqual(evidence.target.schemaHash,evidence.source.schemaHash);
  assert.notEqual(evidence.target.indexCatalogHash,evidence.source.indexCatalogHash);
  assert.equal(hash(readFileSync(fixture.mainPath)),originalFile);

  db.exec('BEGIN');
  try{
    const tables=inspectMainCheckpointV2Catalogue(source).tables;
    const bags=tables.map(table=>{
      const values=Array.from(scanMainCheckpointV2Table(db,table),value=>value.toString('hex')).sort();
      return [table.name,values.length,hash(JSON.stringify(values))];
    });
    assert.ok(bags.some(([name,count])=>name==='schema_migrations'&&count===18));
    assert.equal(evidence.preservedBagsSha256,hash(JSON.stringify(bags)));
    assert.equal(db.prepare("SELECT type FROM main.sqlite_schema WHERE name='campaign_revision_receipts'").get(),undefined);
  }finally{db.exec('ROLLBACK');}

  const {evidenceSha256,sourceMac,targetMac,...body}=evidence;
  const payload=JSON.stringify(body);
  assert.equal(evidenceSha256,hash(payload));
  for(const [side,options,tag] of [['source',source,sourceMac],['target',target,targetMac]]){
    const key=deriveMainCheckpointV2Key(options.integrityKey,options,'migration');
    try{assert.equal(tag,macV2(key,`posta/main-receipt-migration/v1/${side}`,payload));}
    finally{key.fill(0);}
  }

  const next=await proveMainReceiptMigrationCandidate({...input,target:{...target,epochId:'second-candidate-epoch'}});
  assert.equal(next.preservedBagsSha256,evidence.preservedBagsSha256);
  for(const key of ['projectedRoot','schemaHash','indexCatalogHash'])assert.notEqual(next.target[key],evidence.target[key]);

  for(const override of [
    {plan:{...plan,version:2}},
    {plan:{...plan,sourceSchemaVersion:'0017'}},
    {plan:{...plan,receiptSqlSha256:'0'.repeat(64)}},
    {target:{...target,generationId:source.generationId}},
    {target:{...target,epochId:source.epochId}},
    {target:{...target,tenantId:'foreign'}},
    {expectedHead:anchor.genesis},
    {expectedHead:{...expectedHead,version:String(BigInt(expectedHead.version)+1n)}},
    {expectedHead:{...expectedHead,snapshot:'0'.repeat(64)}},
    {source:{...source,integrityKey:Buffer.alloc(32,9)}},
    {source:{...source,assertFence:()=>false}},
  ])await assert.rejects(()=>proveMainReceiptMigrationCandidate({...input,...override}));
  assert.equal(hash(readFileSync(fixture.mainPath)),originalFile);

  const writer=new DatabaseSync(fixture.mainPath);
  try{
    writer.exec('CREATE INDEX fixture_extra_migration_index ON meta(value)');
    await assert.rejects(()=>proveMainReceiptMigrationCandidate(input));
    writer.exec('DROP INDEX fixture_extra_migration_index');
    const capture=writer.prepare("SELECT sql FROM sqlite_schema WHERE name='posta_v2_capture_update_meta'").get().sql;
    const updateMeta=bytes=>{
      writer.exec('BEGIN; DROP TRIGGER posta_v2_capture_update_meta');
      writer.prepare('UPDATE meta SET value=? WHERE key=?').run(bytes,'fixture-typed-bytes');
      writer.exec(capture);
      writer.exec('COMMIT');
    };
    updateMeta(Buffer.from([0,254,128]));
    await assert.rejects(()=>proveMainReceiptMigrationCandidate(input));
    updateMeta(Buffer.from([0,255,128]));
    writer.prepare("UPDATE posta_freshness_log SET commitment=? WHERE position='1'").run('0'.repeat(64));
    await assert.rejects(()=>proveMainReceiptMigrationCandidate(input));
  }finally{writer.close();}
});

test('authenticated 0018 sources require the complete ledger and exact pinned history',async t=>{
  const history=(await loadMigrations()).filter(({id})=>id>='0001'&&id<='0018');
  const plan=describeMainReceiptMigrationPlan(versions);
  assert.equal(plan.sourceLedgerSha256,hash(JSON.stringify(history.map(({id,checksum})=>[id,checksum]))));
  const variants=[
    ['absent',null],
    ['missing intermediate row',db=>db.exec("DELETE FROM schema_migrations WHERE id='0007'")],
    ['extra row',db=>db.exec("INSERT INTO schema_migrations SELECT '0019',name,checksum,applied_at,reversible,description FROM schema_migrations WHERE id='0018'")],
    ['different checksum',db=>db.prepare("UPDATE schema_migrations SET checksum=? WHERE id='0009'").run('0'.repeat(64))],
  ];
  for(const [name,mutate] of variants)await t.test(name,async()=>{
    const db=new DatabaseSync(':memory:');
    const source={db,installationId:'ledger-fixture',tenantId:'tenant',storeId:'main',generationId:'source-v2',epochId:'source-epoch',
      policyVersion:'policy',maxRows:5000,maxBytes:5000000,maxJournalEntries:100,integrityKey:Buffer.alloc(32,11),assertFence:()=>true};
    const legacy={...source,generationId:'fixture-v1',epochId:'legacy-epoch'};
    const target={installationId:source.installationId,tenantId:source.tenantId,storeId:source.storeId,generationId:'candidate',
      epochId:'candidate-epoch',policyVersion:source.policyVersion,maxRows:source.maxRows,maxBytes:source.maxBytes,integrityKey:Buffer.alloc(32,12)};
    try{
      db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
      for(const migration of history){migration.up(db);migration.validateSchema(db);}
      if(mutate){
        seedMigrationLedger(db,history);
        const ledgerDdl=()=>db.prepare("SELECT sql FROM sqlite_schema WHERE name='schema_migrations'").get().sql;
        const exact=ledgerDdl();
        mutate(db);
        assert.equal(ledgerDdl(),exact);
      }
      db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
      db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
      const built=prepareMainCheckpointV2Migration({source:legacy,target:source,expectedSourceCommitment:computeMainCommitment(legacy).commitment});
      const genesis={position:'0',version:'4',commitment:'a'.repeat(64),snapshot:built.root};
      db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(genesis));
      db.exec('COMMIT');
      await assert.rejects(
        ()=>proveMainReceiptMigrationCandidate({source:{...source,genesis},target,expectedHead:genesis,plan}),
        /Ledger da origem 0018 incompatível/,
      );
      assert.equal(db.isTransaction,false);
      assert.deepEqual({...db.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head').get()},genesis);
    }finally{
      source.integrityKey.fill(0);
      target.integrityKey.fill(0);
      db.close();
    }
  });
});
