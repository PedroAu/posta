import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { captureOwnerRevisionSelection, verifyOwnerRevisionCatalogue } from '../server/intake/owner-revision-catalogue.mjs';
import { canonicalMainCheckpointV2AnchorBytes } from '../server/intake/main-checkpoint-v2-anchor.mjs';
import { snapshots, selection, plan } from './helpers/owner-revision-snapshots.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
test('selection is a pinned format only, exact, copied, frozen and without accessor evaluation', () => {
  const value = {...selection};
  const captured = captureOwnerRevisionSelection(value);
  value.campaign = 'another';
  assert.deepEqual(captured, selection);
  assert.ok(Object.isFrozen(captured));
  assert.equal(captureOwnerRevisionSelection({...selection, mainIno:'18446744073709551615'}).mainDev, '0');
  for (const field of Object.keys(selection)) {
    const missing = {...selection};
    delete missing[field];
    assert.throws(() => captureOwnerRevisionSelection(missing));
  }
  let touched = false;
  for (const override of [
    {schemaVersion:'0018'}, {checkpointVersion:'2'}, {storeId:'spool'}, {planSha256:'0'.repeat(64)},
    {catalogueSha256:plan.sourceBusinessCatalogue}, {catalogueSha256:'0'.repeat(64)}, {anchorSha256:'A'.repeat(64)}, {originSha256:''},
    {mainDev:0}, {mainIno:'0'}, {mainDev:'00'}, {mainIno:'18446744073709551616'}, {actor:'x'.repeat(129)},
    {tenantId:'tenant:1'}, {campaign:'id\0'}, {actor:{toString(){ touched = true; return 'actor'; }}},
    {grant:true}, {[Symbol('hidden')]:true},
  ]) assert.throws(() => captureOwnerRevisionSelection({...selection,...override}));
  assert.throws(() => captureOwnerRevisionSelection({...selection, get actor(){ touched = true; return 'actor'; }}));
  assert.throws(() => captureOwnerRevisionSelection(new Proxy(selection, {ownKeys(){ touched = true; return []; }})));
  assert.equal(touched, false);
  assert.throws(() => verifyOwnerRevisionCatalogue(captured));
});

test('independent signed handover and two audited MAIN checkpoints prove only initial 0019 preservation', async t => {
  const pair = await snapshots(t);
  const verify = override => verifyOwnerRevisionCatalogue({...pair, ...override});
  const closed = {catalogueVerified:true, genesisOnly:true, authorityCurrent:false,
    grant:false, admission:false, ack:false, send:false};
  assert.deepEqual(verify(), closed);
  const fake = {candidateOnly:true, authorityVerified:false, activationPermitted:false};
  for (const override of [
    {verifiedHandover:fake}, {verifiedHandover:{...pair.verifiedHandover}}, {candidateOnly:false},
    {finalizationBytes:Buffer.from(JSON.stringify(fake))}, {source:pair.target},
    {source:{...pair.source, integrityKey:pair.target.integrityKey}}, {target:{...pair.target, mainIno:'3'}},
    {assertFence:() => false}, {assertFence:async () => true}, {assertFence:() => undefined},
    ...['tenantId','generationId','epochId','installationId','policyVersion','actor','campaign','anchorSha256','originSha256']
      .map(key => ({selection:{...pair.selection, [key]:'f'.repeat(64)}})),
  ]) assert.throws(() => verify(override));
  const origin = JSON.parse(pair.source.anchorBytes);
  for (const override of [{tenantId:'another'}, {generationId:'new-generation'}, {epochId:'new-epoch'},
    {ownerEmail:'another@example.invalid'}, {mainIno:'2'}]) {
    const source = {...pair.source, mainIno:override.mainIno ?? pair.source.mainIno,
      anchorBytes:canonicalMainCheckpointV2AnchorBytes({...origin,...override})};
    assert.throws(() => verify({source}));
  }
  const anchor = JSON.parse(pair.target.anchorBytes);
  for (const key of ['schemaHash','indexCatalogHash']) {
    const anchorBytes = canonicalMainCheckpointV2AnchorBytes({...anchor, checkpoint:{...anchor.checkpoint, [key]:'0'.repeat(64)}});
    assert.throws(() => verify({target:{...pair.target, anchorBytes}, selection:{...pair.selection, anchorSha256:sha(anchorBytes)}}));
  }
  assert.throws(() => verify({assertFence:() => !pair.target.db.isTransaction}));
  for (const {db} of [pair.source, pair.target]) {
    assert.equal(db.isTransaction, false);
    assert.equal(db.prepare('PRAGMA query_only').get().query_only, 1);
    assert.equal(db.prepare('SELECT count(*) AS n FROM main.schema_migrations').get().n, 18);
  }
  assert.deepEqual(verify(), closed);
  pair.target.db.exec("PRAGMA query_only=OFF; UPDATE posta_freshness_head SET commitment=lower(hex(zeroblob(32))); PRAGMA query_only=ON");
  assert.throws(() => verify());
});

test('even independently rebuilt and signed snapshots reject catalogue, ledger and row drift', async t => {
  const url = new URL('../docs/architecture/ingress-source-cut-data-contract-20261204.md', import.meta.url);
  const cut = [...readFileSync(url, 'utf8').matchAll(/^```sql\n([\s\S]*?)^```$/gm)][1][1];
  assert.equal(sha(cut), 'e822a631052e59931c6aad1601b47cf2ce8ed3acf4b583e3d30b66e82d73ecfb');
  for (const [name, sql, both = false] of [
    ['0018 alone', null],
    ['owner email blob', 'UPDATE users SET email=CAST(email AS BLOB)', true],
    ['SourceCut combined with receipts', cut],
    ['genesis with a preexisting receipt', `INSERT INTO campaign_revision_receipts
      (tenant,actor,campaign,operation_id,authority_id,contract_version,action,request_digest,finished_at,status,reject_code)
      VALUES('tenant','user:1','campaign:1','00000000-0000-4000-8000-000000000001',lower(hex(zeroblob(32))),
      1,'review',lower(hex(zeroblob(32))),'2026-12-16T00:00:00.000Z',409,'campaign_ineligible')`],
    ['extra trigger', 'CREATE TRIGGER unexpected AFTER INSERT ON campaign_revision_receipts BEGIN SELECT 1; END'],
    ['extra ledger object', 'CREATE INDEX unknown_ledger_index ON schema_migrations(name)', true],
    ['missing ledger entry', "DELETE FROM schema_migrations WHERE id='0002'", true],
    ['changed ledger checksum', "UPDATE schema_migrations SET checksum='changed' WHERE id='0001'", true],
    ['invalid ledger metadata', "UPDATE schema_migrations SET name=name||char(0) WHERE id='0018'", true],
    ['undesired 0019 ledger row', "INSERT INTO schema_migrations SELECT '0019',name,checksum,applied_at,reversible,description FROM schema_migrations WHERE id='0018'", true],
    ['changed original timestamp', "UPDATE schema_migrations SET applied_at='2026-12-11T12:00:00Z' WHERE id='0018'"],
    ['changed typed row', "UPDATE meta SET value=X'FF0002' WHERE key='typed'"],
  ]) await t.test(name, async sub => {
    const pair = await snapshots(sub, {withReceipts:sql !== null, mutate(db, next){ if (sql && (next || both)) db.exec(sql); }});
    assert.throws(() => verifyOwnerRevisionCatalogue(pair));
    assert.equal(pair.source.db.isTransaction, false);
    assert.equal(pair.target.db.isTransaction, false);
  });
});

test('closed FD6 binds both MAIN snapshots and revokes a campaign switch', {skip:process.platform !== 'linux'}, async t => {
  const {isolateOwnerRevision, negotiateSnapshotSelection} = await import('./helpers/owner-revision-origin.mjs');
  if (isolateOwnerRevision(t, import.meta.url)) return;
  const {readSync} = await import('node:fs');
  const {verifyClosedOwnerRevisionCatalogue} = await import('../server/intake/owner-revision-catalogue.mjs');
  const pair = await snapshots(t, {mutate(db) {
    db.exec("INSERT INTO entities VALUES('campaign:2','tenant','campaigns','{}','2026-12-16')");
  }});
  const other = {...pair, selection:{...pair.selection, campaign:'campaign:2'}};
  const expected = verifyOwnerRevisionCatalogue(pair);
  assert.deepEqual(verifyOwnerRevisionCatalogue(other), expected);
  const session = await negotiateSnapshotSelection(pair);
  const verify = verifyClosedOwnerRevisionCatalogue;
  assert.deepEqual(verify(session, pair), expected);
  assert.throws(() => verify({...session}, pair));
  assert.throws(() => verify(session, other));
  assert.throws(session.check);
  assert.throws(() => verify(session, pair));
  assert.throws(() => readSync(35, Buffer.alloc(1)), {code:'EAGAIN'});
});
