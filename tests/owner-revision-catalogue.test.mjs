import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { captureOwnerRevisionSelection, verifyOwnerRevisionCatalogue } from '../server/intake/owner-revision-catalogue.mjs';
import { canonicalMainCheckpointV2AnchorBytes } from '../server/intake/main-checkpoint-v2-anchor.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/journal-schema.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { prepareMainCheckpointV2Migration } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { loadMigrations } from '../server/migrations/runner.mjs';
import receipts from '../server/migrations/fixtures/0019-campaign-revision-receipts.mjs';
import { describeMainReceiptMigrationPlan } from '../scripts/main-checkpoint-receipt-migration-plan.mjs';
import { mainCheckpointMigrationHandoverFixture } from './helpers/main-checkpoint-migration-fixture.mjs';
import { seedMigrationLedger } from './helpers/receipt-migration-fixture.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const plan = describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018', targetSchemaVersion:'0019'});
const selection = {
  installationId:'installation', tenantId:'tenant', generationId:'new-generation', epochId:'new-epoch',
  policyVersion:'policy', storeId:'main', mainDev:'0', mainIno:'2', actor:'user:1', campaign:'campaign:1',
  schemaVersion:'0019', checkpointVersion:2, planSha256:plan.planSha256, catalogueSha256:plan.targetBusinessCatalogue,
  anchorSha256:'a'.repeat(64), originSha256:'b'.repeat(64),
};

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
    {catalogueSha256:plan.sourceBusinessCatalogue}, {anchorSha256:'A'.repeat(64)}, {originSha256:''},
    {mainDev:0}, {mainIno:'0'}, {mainDev:'00'}, {mainIno:'18446744073709551616'}, {actor:'x'.repeat(129)},
    {tenantId:'tenant:1'}, {campaign:'id\0'}, {actor:{toString(){ touched = true; return 'actor'; }}},
    {grant:true}, {[Symbol('hidden')]:true},
  ]) assert.throws(() => captureOwnerRevisionSelection({...selection,...override}));
  assert.throws(() => captureOwnerRevisionSelection({...selection, get actor(){ touched = true; return 'actor'; }}));
  assert.throws(() => captureOwnerRevisionSelection(new Proxy(selection, {ownKeys(){ touched = true; return []; }})));
  assert.equal(touched, false);
  assert.throws(() => verifyOwnerRevisionCatalogue(captured));
});

async function snapshots(t, {mutate, withReceipts = true} = {}) {
  const history = await loadMigrations();
  assert.equal(history.at(-1).id, '0018');
  function make(next) {
    const db = new DatabaseSync(':memory:'), integrityKey = Buffer.alloc(32, next ? 22 : 11);
    t.after(() => { db.close(); integrityKey.fill(0); });
    const config = {db, installationId:'installation', storeId:'main', policyVersion:'policy',
      generationId:next ? 'new-generation' : 'old-generation', epochId:next ? 'new-epoch' : 'old-epoch',
      maxRows:5000, maxBytes:5000000, integrityKey, assertFence:() => true};
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN');
    for (const migration of history) migration.up(db);
    seedMigrationLedger(db, history);
    if (next && withReceipts) receipts.up(db);
    db.exec(`INSERT INTO tenants VALUES('tenant','Tenant',0,'{}');
      INSERT INTO users VALUES('user:1','tenant','owner@example.invalid','Owner','unused');
      INSERT INTO entities VALUES('campaign:1','tenant','campaigns','{}','2026-12-16');
      INSERT INTO meta VALUES('typed',X'FF0001')`);
    if (mutate) mutate(db, next);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const legacy = {...config, generationId:'legacy'};
    const built = prepareMainCheckpointV2Migration({source:legacy, target:config,
      expectedSourceCommitment:computeMainCommitment(legacy).commitment});
    return {db, integrityKey, config, built};
  }
  function seal({db, integrityKey, config, built}, genesis, mainIno) {
    db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)')
      .run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    db.exec('COMMIT; PRAGMA query_only=ON');
    const anchorBytes = canonicalMainCheckpointV2AnchorBytes({
      protocol:'POSTA_INTAKE_MAIN_ANCHOR_V4', installationId:'installation', tenantId:'tenant', storeId:'main',
      generationId:config.generationId, epochId:config.epochId, policyVersion:'policy',
      mainDev:'0', mainIno, mainPath:'/var/lib/posta-intake-coordinator/main.sqlite', integrityKeySha256:sha(integrityKey),
      genesis, maxRows:config.maxRows, maxBytes:config.maxBytes, maxJournalEntries:100, ownerEmail:'owner@example.invalid',
      authFingerprintKeyId:'auth-key', authFingerprintKeySha256:'f'.repeat(64),
      checkpoint:{protocol:'POSTA_MAIN_MERKLE_V2', genesisRoot:built.root, schemaHash:built.schema,
        indexCatalogHash:built.indexCatalogHash, migrationSealSha256:'c'.repeat(64), migrationLinkSha256:'d'.repeat(64)},
    });
    return {db, integrityKey, anchorBytes, mainDev:'0', mainIno};
  }
  const from = make(false), to = make(true);
  const oldHead = {position:'0', version:'41', commitment:'a'.repeat(64), snapshot:from.built.root};
  const proof = mainCheckpointMigrationHandoverFixture({oldHead, newRoot:to.built.root, targetKey:to.integrityKey});
  const source = seal(from, oldHead, '1'), target = seal(to, proof.verifiedHandover.payload.newGenesis, '2');
  return {source, target, ...proof, assertFence:() => true,
    selection:{...selection, anchorSha256:sha(target.anchorBytes), originSha256:proof.verifiedHandover.digest}};
}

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
  const {fstatSync, readSync, writeSync} = await import('node:fs');
  if (process.argv[2] !== '--local-fd6') {
    const {spawnSync} = await import('node:child_process');
    const {fileURLToPath} = await import('node:url');
    // Run outside the test runner's descriptor space. No listener or network.
    const child = spawnSync('python3', ['-I','-B','-c',`
import os, socket, sys
scope, supervisor = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
peer, sender = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
for sock, fd in ((sender, 35), (peer, 34), (supervisor, 7), (scope, 6)):
    sock.setblocking(False)
    os.dup2(sock.fileno(), fd, inheritable=True)
os.environ.pop('NODE_TEST_CONTEXT', None)
os.environ['INVOCATION_ID'] = '5' * 32
os.execv(sys.argv[1], sys.argv[1:])
`, process.execPath, '--test-name-pattern=^closed FD6 binds', fileURLToPath(import.meta.url), '--local-fd6'],
    {encoding:'utf8', timeout:60000});
    assert.equal(child.status, 0, child.stderr + child.stdout);
    assert.match(child.stdout, /closed catalogue verified/);
    return;
  }
  const {negotiateClosedOwnerRevision} = await import('../server/intake/operational-owner-revision-scope.mjs');
  const {verifyClosedOwnerRevisionCatalogue} = await import('../server/intake/owner-revision-catalogue.mjs');
  const pair = await snapshots(t, {mutate(db) {
    db.exec("INSERT INTO entities VALUES('campaign:2','tenant','campaigns','{}','2026-12-16')");
  }});
  const other = {...pair, selection:{...pair.selection, campaign:'campaign:2'}};
  const expected = verifyOwnerRevisionCatalogue(pair);
  assert.deepEqual(verifyOwnerRevisionCatalogue(other), expected);
  const identity = {
    localGeneration:'11111111-1111-4111-b111-111111111111', bootId:'22222222-2222-4222-8222-222222222222',
    supervisorInvocationId:'3'.repeat(32), senderInvocationId:'4'.repeat(32), coordinatorInvocationId:'5'.repeat(32),
    scopeInode:fstatSync(6).ino, coordinatorInode:fstatSync(34).ino, senderInode:fstatSync(35).ino,
    releaseSha256:'c'.repeat(64),
  };
  const frame = value => Buffer.from(JSON.stringify(value, (_, item) =>
    item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : 1)) : item) + '\n');
  const launcher = {
    protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_OWNER_REVISION_V1', op:'mode', phase:'launcher', requestId:'d'.repeat(32),
    mode:'closed', profile:'owner-test-v1', identity, pairVerified:false, grant:false, ack:false, deletePermitted:false,
    send:false, selectionSha256:sha(frame(pair.selection)), launcherSha256:null,
  };
  const launcherSha256 = sha(frame(launcher));
  const pending = negotiateClosedOwnerRevision({selection:pair.selection, identity, launcherRequestId:launcher.requestId, launcherSha256});
  const packet = Buffer.alloc(4097);
  const request = JSON.parse(packet.subarray(0, readSync(7, packet)));
  assert.deepEqual(request, {protocol:'POSTA_SUPERVISOR_OPERATION_SCOPE_V1',op:'mode',phase:'runtime',requestId:request.requestId});
  writeSync(7, frame({...launcher, phase:'runtime', requestId:request.requestId, pairVerified:true, launcherSha256}));
  const session = await pending;
  const verify = verifyClosedOwnerRevisionCatalogue;
  assert.deepEqual(verify(session, pair), expected);
  assert.throws(() => verify({...session}, pair));
  assert.throws(() => verify(session, other));
  assert.throws(session.check);
  assert.throws(() => verify(session, pair));
  assert.throws(() => readSync(35, packet), {code:'EAGAIN'});
  process.stdout.write('closed catalogue verified\n');
});
