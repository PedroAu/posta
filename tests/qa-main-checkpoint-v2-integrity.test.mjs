import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from "../server/intake/main-checkpoint-v2.mjs";
import { parseMainCheckpointV2Anchor } from "../server/intake/main-checkpoint-v2-anchor.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import { prepareMainCheckpointV2Migration, openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation } from "../server/intake/main-checkpoint-v2-gateway.mjs";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec("BEGIN; CREATE TABLE contacts(id TEXT,value BLOB); CREATE TABLE jobs(id TEXT); CREATE TABLE suppressions(email TEXT); CREATE TABLE intake_replay_applied(id TEXT); INSERT INTO contacts VALUES('c',x'00ff')");
  const target = { db, installationId:"installation",storeId:"main",generationId:"new",epochId:"epoch",policyVersion:"policy",integrityKey:Buffer.alloc(32,9),assertFence:()=>true,maxRows:100,maxBytes:100000,maxNodes:100000 };
  const source = {...target,generationId:"old"};
  const before = computeMainCommitment(source).commitment;
  const migration = prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment:before});
  db.exec("COMMIT");
  return {db,target,root:migration.root};
}

test("QA V2 full reopen rejects orphan internal nodes or rows belonging to an undeclared tree", () => {
  for (const sql of [
    "INSERT INTO posta_main_v2_tree_nodes VALUES('undeclared_tree','','" + "0".repeat(64) + "',1)",
    "INSERT INTO posta_main_v2_tree_rows VALUES('undeclared_tree','" + "0".repeat(64) + "',x'00',1)",
  ]) {
    const f = fixture(); let gateway;
    try {
      f.db.exec("BEGIN;"+sql);
      assert.throws(() => { gateway = openMainCheckpointV2Gateway({...f.target,expectedRoot:f.root}); });
    } finally { closeMainCheckpointV2Gateway(gateway); if(f.db.isTransaction)f.db.exec("ROLLBACK");f.db.close(); }
  }
});

test("QA migration preserves a wide table accepted by the V1 oracle", () => {
  const db = new DatabaseSync(":memory:"); let gateway;
  try {
    const columns = Array.from({length:510},(_,index)=>`c${index} TEXT`).join(",");
    db.exec(`BEGIN;CREATE TABLE contacts(${columns});CREATE TABLE jobs(id TEXT);CREATE TABLE suppressions(id TEXT);CREATE TABLE intake_replay_applied(id TEXT)`);
    const source = {db,installationId:"installation",storeId:"main",generationId:"old",epochId:"epoch",policyVersion:"policy",integrityKey:Buffer.alloc(32,9),assertFence:()=>true,maxRows:100,maxBytes:10000000};
    const expectedSourceCommitment = computeMainCommitment(source).commitment;
    const target={...source,generationId:"new"};
    const prepared = prepareMainCheckpointV2Migration({source,target,expectedSourceCommitment});
    assert.equal(prepared.activationPermitted, false);
    assert.equal(prepared.sourceCommitment, expectedSourceCommitment);
    gateway=openMainCheckpointV2Gateway({...target,expectedRoot:prepared.root});
    beginMainCheckpointV2Mutation(gateway,prepared.root);
    const values=Array.from({length:510},(_,i)=>i%4===0?Buffer.from([0,255]):i%4===1?"ação😀\0fim":i%4===2?null:123);
    db.prepare("INSERT INTO contacts VALUES("+values.map(()=>"?").join(",")+")").run(...values);
    db.exec("UPDATE contacts SET c509='updated'");
    const final=finishMainCheckpointV2Mutation(gateway);
    const rebuilt=rebuildInstalledMainCheckpointV2(target);
    try {assert.equal(final.commitment,rebuilt.root);} finally {closeMainCheckpointV2(rebuilt);}
  } finally {closeMainCheckpointV2Gateway(gateway); db.close(); }
});

test("QA gateway cannot be reopened under a different identity or key", () => {
  const f=fixture();
  try {
    f.db.exec("BEGIN");
    for(const changed of [{generationId:"other"},{storeId:"other"},{epochId:"other"},{installationId:"other"},{policyVersion:"other"},{integrityKey:Buffer.alloc(32,8)}]) {
      assert.throws(()=>openMainCheckpointV2Gateway({...f.target,...changed,expectedRoot:f.root}));
    }
  } finally {if(f.db.isTransaction)f.db.exec("ROLLBACK");f.db.close();}
});

test("QA V3 anchor refuses array coercion for the integrity key digest", () => {
  const h="a".repeat(64);
  const anchor={protocol:"POSTA_INTAKE_MAIN_ANCHOR_V3",installationId:"i",tenantId:"t",storeId:"main",generationId:"g",epochId:"e",policyVersion:"p",mainPath:"/var/lib/posta-intake-coordinator/main.sqlite",mainDev:"1",mainIno:"2",integrityKeySha256:[h],genesis:{position:"0",version:"0",commitment:h,snapshot:h},maxRows:100,maxBytes:10000,maxJournalEntries:10,ownerEmail:"owner@example.invalid",checkpoint:{protocol:"POSTA_MAIN_MERKLE_V2",genesisRoot:h,schemaHash:h,indexCatalogHash:h,migrationSealSha256:h,migrationLinkSha256:h}};
  assert.throws(()=>parseMainCheckpointV2Anchor(Buffer.from(JSON.stringify(anchor))));
});
