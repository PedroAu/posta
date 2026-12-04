import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { createOperationalV2AuthorityFixture, operationalV2AuthorityFixtureIdentity as identity } from './helpers/operational-v2-authority-fixture.mjs';
import { executeOperationalPublicTokenLookupCandidateFixture as lookup, executeOperationalPublicTokenLookup as selectedLookup, loadOperationalMainCoordinatorContextFixture, executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { createMainCheckpointV2JournalHeadVerifier, authenticateMainCheckpointV2JournalHead, deriveFreshnessJournalEntryCommitment, closeFreshnessJournalVerifier } from '../server/intake/freshness-journal-verifier.mjs';
import { createOperationalV2DispatchChannelFixture, createOperationalV2DispatchClient } from '../server/intake/operational-v2-dispatch-client.mjs';
import { captureOperationalV2AuthorityRequest, buildOperationalV2AuthorityResponse } from '../server/intake/operational-v2-authority-protocol.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/journal-schema.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { rebuildInstalledMainCheckpointV2, closeMainCheckpointV2 } from '../server/intake/main-checkpoint-v2.mjs';
import { openMainCheckpointV2Gateway, closeMainCheckpointV2Gateway, computeMainCheckpointV2Gateway, beginMainCheckpointV2Mutation, finishMainCheckpointV2Mutation, pageMainCheckpointV2ReadSet } from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { proveOperationalUnsubscribeInspect, finishOperationalUnsubscribeInspect, closeOperationalUnsubscribeInspect } from '../server/intake/operational-unsubscribe-readset.mjs';
import { inspectPublicTokenInSnapshot } from '../server/intake/operational-public-token-domain.mjs';

const enabled = process.platform === 'linux';
const request = token => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token } });
const options = { staging: true, compact: true, runtimeStatus: true, reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, contacts: 1 };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

function advanceSyntheticJournal(f) {
  const db = new DatabaseSync(f.mainPath);
  const anchor = JSON.parse(readFileSync(join(f.credentialDirectory, 'posta-intake-main-anchor')));
  let verifier;
  try {
    verifier = createMainCheckpointV2JournalHeadVerifier({ db, ...Object.fromEntries([
      'installationId', 'storeId', 'generationId', 'epochId', 'policyVersion', 'genesis', 'maxRows', 'maxBytes', 'maxJournalEntries',
    ].map(key => [key, anchor[key]])), integrityKey: Buffer.alloc(32, 19), resourceKind: 'main', orderedSpool: false, assertFence: () => true });
    db.exec('BEGIN IMMEDIATE');
    const old = authenticateMainCheckpointV2JournalHead(verifier);
    const entry = { previousCommitment: old.commitment, operationId: 'architect-cancel-checkpoint', operationType: 'cancel-checkpoint',
      position: String(BigInt(old.position) + 1n), version: String(BigInt(old.version) + 2n), snapshot: old.snapshot };
    const commitment = deriveFreshnessJournalEntryCommitment(verifier, entry);
    db.prepare('INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)').run(entry.position, entry.version, entry.operationId, entry.operationType, entry.previousCommitment, entry.snapshot, commitment);
    db.prepare('UPDATE posta_freshness_head SET position=?,version=?,commitment=?').run(entry.position, entry.version, commitment);
    const next = authenticateMainCheckpointV2JournalHead(verifier);
    assert.equal(next.snapshot, old.snapshot);
    assert.notEqual(next.commitment, old.commitment);
    assert.equal(next.journalVerified, true);
    db.exec('COMMIT');
    return { old, next };
  } finally { if (verifier) closeFreshnessJournalVerifier(verifier); db.close(); }
}

test('context rejects an independently authenticated later journal with unchanged snapshot', { skip: !enabled }, async () => {
  let armed = false, changed, f, context, session;
  f = await createMainV3Fixture({ ...options, beforeObserveHead() { if (armed) changed = advanceSyntheticJournal(f); } });
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    armed = true;
    await assert.rejects(lookup(context, session, request('absent')), error => error.status === 503);
    assert.ok(changed);
    assert.equal(changed.old.snapshot, changed.next.snapshot);
    assert.equal(f.calls.filter(value => value === 'reserve').length, 0);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('head version substitution with identical snapshot and commitment is not an authenticated head', { skip: !enabled }, async () => {
  let armed = false, before, after, f, context, session;
  f = await createMainV3Fixture({ ...options, beforeObserveHead() {
    if (!armed) return;
    const db = new DatabaseSync(f.mainPath);
    try {
      before = db.prepare('SELECT * FROM posta_freshness_head').get();
      db.prepare('UPDATE posta_freshness_head SET version=?').run(String(BigInt(before.version) + 2n));
      after = db.prepare('SELECT * FROM posta_freshness_head').get();
    } finally { db.close(); }
  } });
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); armed = true;
    await assert.rejects(lookup(context, session, request('absent')), error => error.status === 503);
    assert.equal(before.snapshot, after.snapshot); assert.equal(before.commitment, after.commitment);
    assert.notEqual(before.version, after.version);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

// A separate admitted V1 checkpoint, not a V2 fixture with its gateway bypassed.
async function legacyFixture(beforeObserve) {
  process.env.NODE_ENV = 'production'; process.env.AWS_LAMBDA_FUNCTION_NAME = 'architect-v1-fixture';
  const authority = await createOperationalV2AuthorityFixture();
  process.env.NODE_ENV = 'test'; process.env.POSTA_TEST_SLICE = '1'; delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'posta-architect-v1-'))), credentialDirectory = join(root, 'credentials');
  chmodSync(root, 0o700); mkdirSync(credentialDirectory, { mode: 0o700 });
  const mainPath = join(root, 'main.sqlite'), pinPath = join(root, 'anchor.sha256'), key = Buffer.alloc(32, 49);
  const base = { ...Object.fromEntries(['installationId', 'storeId', 'generationId', 'epochId'].map(key => [key, identity[key]])), policyVersion: 'policy-v2' };
  const db = new DatabaseSync(mainPath);
  db.exec(`CREATE TABLE contacts(id TEXT); CREATE TABLE jobs(id TEXT,tenant TEXT,token TEXT,mode TEXT); CREATE TABLE suppressions(id TEXT); CREATE TABLE intake_replay_applied(id TEXT); ${FRESHNESS_JOURNAL_SCHEMA.head}; ${FRESHNESS_JOURNAL_SCHEMA.log}; INSERT INTO jobs VALUES('job','tenant','legacy-token','ses'); BEGIN`);
  const snapshot = computeMainCommitment({ db, ...base, integrityKey: key, maxRows: 1000, maxBytes: 100000, assertFence: () => true }).commitment;
  db.exec('ROLLBACK');
  const genesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot };
  db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(...Object.values(genesis)); db.close(); chmodSync(mainPath, 0o600);
  const stat = statSync(mainPath, { bigint: true });
  const anchor = { protocol: 'POSTA_INTAKE_MAIN_ANCHOR_V1', ...base, tenantId: 'tenant', mainPath, mainDev: String(stat.dev), mainIno: String(stat.ino),
    integrityKeySha256: sha(key), genesis, maxRows: 1000, maxBytes: 100000, maxJournalEntries: 1000 };
  const bytes = Buffer.from(JSON.stringify(anchor));
  writeFileSync(join(credentialDirectory, 'posta-intake-main-anchor'), bytes, { mode: 0o400 });
  writeFileSync(join(credentialDirectory, 'posta-intake-main-integrity-key'), key, { mode: 0o400 });
  writeFileSync(pinPath, sha(bytes) + '\n', { mode: 0o444 });
  const calls = [];
  const client = createOperationalV2DispatchClient({ bindings: authority.bindings, verifiedHandover: authority.verifiedHandover,
    channel: createOperationalV2DispatchChannelFixture({ async exchange(method, body) {
      calls.push(method); assert.equal(method, 'observeHead');
      const input = captureOperationalV2AuthorityRequest(method, JSON.parse(body));
      assert.deepEqual(input.payload, { expectedVersion: genesis.version, previousPosition: genesis.position, previousCommitment: genesis.commitment });
      beforeObserve(mainPath);
      return Buffer.from(JSON.stringify(buildOperationalV2AuthorityResponse(method, input, body, { transport: 'RESPONSE_RECEIVED', remoteState: 'CONFIRMED', clean: false, admission: false, ack: false })));
    } }) });
  return { mainPath, calls, load: () => loadOperationalMainCoordinatorContextFixture({ mainPath, pinPath, credentialDirectory,
    mainFd: openSync(mainPath, 'r+'), pinFd: openSync(pinPath, 'r'), uid: process.getuid(), gid: process.getgid() }, client),
  async close() { await client.closeAndWait(); key.fill(0); rmSync(root, { recursive: true, force: true }); } };
}

test('operational selector preserves admitted V1 full audits before and after authority observation', { skip: !enabled }, async () => {
  let tamperAfter = false, context, session;
  const f = await legacyFixture(path => {
    // Proves that no SQLite read transaction crosses the authority await.
    const db = new DatabaseSync(path);
    try { db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE'); if (tamperAfter) db.exec("INSERT INTO contacts VALUES('unrelated-row')"); db.exec('COMMIT'); }
    finally { db.close(); }
  });
  try {
    context = await f.load(); session = createMainV3Supervisor(context);
    assert.deepEqual(await selectedLookup(context, session, request('legacy-token')), { found: true });
    assert.deepEqual(await selectedLookup(context, session, request('absent')), { found: false });
    const db = new DatabaseSync(f.mainPath);
    db.exec("INSERT INTO contacts VALUES('before')"); db.close();
    const observations = f.calls.length;
    await assert.rejects(selectedLookup(context, session, request('legacy-token')), error => error.status === 503);
    assert.equal(f.calls.length, observations, 'first full audit refuses unrelated corruption before observeHead');
    const restore = new DatabaseSync(f.mainPath); restore.exec('DELETE FROM contacts'); restore.close();
    tamperAfter = true;
    await assert.rejects(selectedLookup(context, session, request('legacy-token')), error => error.status === 503);
    assert.equal(f.calls.length, observations + 1, 'second full audit refuses unrelated corruption after observeHead');
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('transport exception fails closed through client invalidation before the recovery latch can be observed', { skip: !enabled }, async () => {
  let armed = false, context, session;
  const f = await createMainV3Fixture({ ...options, beforeObserveHead() { if (armed) throw new Error('synthetic transport failure'); } });
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); armed = true;
    await assert.rejects(lookup(context, session, request('absent')), error => error.status === 503);
    const observations = f.calls.length;
    await assert.rejects(lookup(context, session, request('absent')), error => error.status === 503);
    assert.equal(f.calls.length, observations);
    // status() closes an invalid context; call it only AFTER proving that the
    // second lookup already fails without that extra closing side effect.
    assert.throws(() => context.status(), /unavailable/i);
  } finally { if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close(); }
});

test('real gateway consumes 128+1 authenticated cancellation rows and reproves the invisible token', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options);
  let context, session, diagnostics, db, rebuilt, gateway, proof;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true); diagnostics = createMainV3Diagnostics(context);
    for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish'])
      assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, step);
    closeProviderDiagnosticsChannel(diagnostics.channel); diagnostics = undefined;
    closeOperationalSupervisorSession(session); session = undefined; context.close(); context = undefined;
    db = new DatabaseSync(f.mainPath); db.exec('PRAGMA recursive_triggers=ON; BEGIN');
    const config = { db, installationId: identity.installationId, storeId: 'main', generationId: identity.generationId,
      epochId: identity.epochId, policyVersion: 'policy-v2', integrityKey: Buffer.alloc(32, 19), maxRows: 10000, maxBytes: 10000000,
      maxNodes: 100000, assertFence: () => true };
    rebuilt = rebuildInstalledMainCheckpointV2(config);
    gateway = openMainCheckpointV2Gateway({ ...config, expectedRoot: rebuilt.root });
    const anchor = { ...config, tenantId: 'tenant', ownerEmail: 'owner@example.invalid' };
    const token = db.prepare('SELECT token FROM jobs').get().token;
    const intent = db.prepare('SELECT id,tenant,campaign,actor,created_at FROM campaign_schedule_intents').get();
    const root = () => computeMainCheckpointV2Gateway(gateway).commitment;
    beginMainCheckpointV2Mutation(gateway, root());
    // Adversarial synthetic history: temporarily bypass only the no-repeat
    // business trigger, then restore its EXACT SQL before gateway validation.
    // This is not a valid application write and never enters the main context.
    const trigger = db.prepare("SELECT sql FROM sqlite_schema WHERE name='campaign_schedule_audit_no_replace'").get().sql;
    db.exec('DROP TRIGGER campaign_schedule_audit_no_replace');
    for (let i = 0; i < 129; i++) db.prepare('INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)')
      .run(`architect-cancel-${String(i).padStart(3, '0')}`, intent.id, intent.tenant, intent.campaign, intent.actor, 'cancel', intent.created_at);
    db.exec(trigger); finishMainCheckpointV2Mutation(gateway); db.exec('COMMIT; BEGIN');
    const query = { expectedGlobalRoot: root(), indexId: 'read_schedule_audit_v1',
      cells: [intent.id, 'cancel'].map(value => ({ type: 'text', value: Buffer.from(value) })), limit: 128 };
    const first = pageMainCheckpointV2ReadSet(gateway, query);
    assert.equal(first.items.length, 128); assert.equal(first.rangeExhausted, false); assert.equal(first.complete, false);
    const last = pageMainCheckpointV2ReadSet(gateway, { ...query, cursor: first.nextCursor });
    assert.equal(last.items.length, 1); assert.equal(last.rangeExhausted, true); assert.equal(last.complete, false); assert.equal(last.nextCursor, null);
    assert.equal(first.cardinality + last.cardinality, 129);
    const input = request(token), snapshot = root();
    assert.deepEqual(inspectPublicTokenInSnapshot(db, anchor, input), { found: false });
    proof = proveOperationalUnsubscribeInspect(db, gateway, snapshot, anchor, input, () => true);
    assert.ok(proof); db.exec('ROLLBACK; BEGIN');
    assert.deepEqual(finishOperationalUnsubscribeInspect(proof, db, gateway, snapshot, anchor, input, () => true), { found: false });
    assert.throws(() => finishOperationalUnsubscribeInspect(proof, db, gateway, snapshot, anchor, input, () => true), error => error.status === 503);
  } finally {
    closeOperationalUnsubscribeInspect(proof);
    if (gateway) closeMainCheckpointV2Gateway(gateway); if (rebuilt) closeMainCheckpointV2(rebuilt);
    if (db) { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
    if (diagnostics) closeProviderDiagnosticsChannel(diagnostics.channel);
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
  }
});
