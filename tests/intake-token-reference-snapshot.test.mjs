import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from '../server/migrations/0006-schedule-operation-reconciliation.mjs';
import { QUEUE_RECONCILIATION_SCHEMA_SQL } from '../server/migrations/0007-queue-reconciliation.mjs';
import { SUPPRESSION_LOOKUP_SQL } from '../server/migrations/0009-suppression-lookup.mjs';
import { CONSENT_SUPPRESSION_GUARD_SQL } from '../server/migrations/0010-consent-suppression-guard.mjs';
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent, insertBoundCampaignJob } from '../server/consent-ledger.mjs';
import { buildMemoryTokenIndex, captureTokenReference, TokenNotInIndex } from '../server/intake/token-reference-snapshot.mjs';
import { createNonceAllocator } from '../server/intake/envelope.mjs';
import { createSpoolStore } from '../server/intake/spool-store.mjs';
import { createUnsubscribeReplay } from '../server/intake/replay.mjs';
import { initializeManagedSpoolSchema } from '../server/intake/spool-schema.mjs';
import { computeSpoolCommitment } from '../server/intake/spool-checkpoint.mjs';
import { computeMainCommitment } from '../server/intake/main-checkpoint.mjs';
import { createAsyncCommitExecutor, FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/async-commit-executor.mjs';
import { createIntakeCoordinatorCore } from '../server/intake/coordinator-core.mjs';
import { createIsolatedTokenIndex } from '../server/intake/isolated-token-index.mjs';
import { createPrivateAsyncSpool, createAsyncIntakeCoordinator } from '../server/intake/private-async-spool.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-token-reference-'));
  const db = new DatabaseSync(join(dir, 'main.sqlite'));
  const spoolDb = new DatabaseSync(join(dir, 'spool.sqlite'));
  let spoolOpen = true;
  t.after(() => { if (spoolOpen) spoolDb.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL + MAINTENANCE_ATTRIBUTION_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL + SCHEDULE_OPERATIONS_SCHEMA_SQL + QUEUE_RECONCILIATION_SCHEMA_SQL + CONSENT_LEDGER_SCHEMA_SQL);
  const stamp = '2026-11-05T12:00:00.000Z', token = 'a'.repeat(64);
  db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('t', 'fixture', 0, '{}');
  db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('owner', 't', 'owner@example.invalid', 'Owner', '!');
  db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('c', 't', 'person@example.invalid', 'Pessoa', 'tag', 'subscribed', 1, 'fixture', stamp);
  const grant = () => grantExplicitConsent(db, { tenant: 't', contact: 'c', purpose: 'marketing', actor: 'owner', evidence: 'synthetic', now: new Date(stamp) });
  const epoch = grant();
  const job = { id: 'j', tenant: 't', campaign: 'campaign', contact: 'c', email: 'person@example.invalid', status: 'queued', mode: 'ses', html: '', subject: '', sender: '', reply_to: '', token, created: stamp };
  db.exec('BEGIN'); insertBoundCampaignJob(db, { job, tenant: 't', contact: 'c', purpose: 'marketing', now: new Date(stamp) }); db.exec('COMMIT');
  const options = { db, installationId: 'i', tenantId: 't', token, deliveryKey: Buffer.alloc(32, 7) };
  const capture = () => { db.exec('BEGIN'); try { return captureTokenReference(options); } finally { db.exec('ROLLBACK'); } };
  const regrant = () => { db.prepare('UPDATE intake_subscription_epochs SET current=0 WHERE epoch_id=?').run(epoch); return grant(); };
  return { db, spoolDb, token, options, epoch, capture, regrant, detachSpool() { spoolDb.close(); spoolOpen = false; } };
}

function replaySetup(f) {
  createNonceAllocator(f.spoolDb).initialize({ installationId: 'i', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
  const keyProvider = { activeWrite(_i, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2), keyId: purpose, epochId: 'e', proof: 'fixture' }; }, readById(_i, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2) }; } };
  const clock = { now: () => new Date('2026-11-05T12:00:00Z') }, lock = (_id, fn) => fn();
  const spoolStore = createSpoolStore({ db: f.spoolDb, installationId: 'i', tenantId: 't', generationId: 'g', policyVersion: 'p', maxRecords: 10, maxPayloadBytes: 16384, clock, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: lock });
  const replay = createUnsubscribeReplay({ spoolDb: f.spoolDb, mainDb: f.db, spoolStore, installationId: 'i', tenantId: 't', policyVersion: 'p', policy: { allowCurrent: true, allowHistorical: true }, clock, withIdentityLock: lock });
  return { replay, spoolStore };
}

function replayFixture(f, captured) {
  const { replay, spoolStore } = replaySetup(f);
  const intent = spoolStore.persist({ kind: 'unsubscribe', deliveryFields: [captured.deliveryId], verifiedDigest: createHash('sha256').update(captured.reference).digest(), plaintext: captured.reference });
  return { intent, replay, spoolStore };
}

test('captura usa snapshot real de consentimento e falha para token ou tenant sem vínculo', t => {
  const f = fixture(t);
  assert.throws(() => captureTokenReference(f.options), /unavailable/);
  const old = f.capture();
  const reference = JSON.parse(old.reference.toString('utf8'));
  assert.equal(reference.version, 2);
  assert.deepEqual(reference.consentSnapshot, [{ epochId: f.epoch, purposeId: 'marketing', active: true }]);
  assert.equal(old.reference.includes(Buffer.from(f.token)), false);
  const next = f.regrant();
  const current = f.capture();
  assert.notEqual(current.deliveryId, old.deliveryId);
  assert.deepEqual(JSON.parse(current.reference.toString('utf8')).consentSnapshot.map(x => [x.epochId, x.active]).sort(), [[f.epoch, false], [next, true]].sort());
  f.db.exec('BEGIN');
  try {
    assert.throws(() => captureTokenReference({ ...f.options, tenantId: 'other' }), /unavailable/);
    assert.throws(() => captureTokenReference({ ...f.options, token: 'b'.repeat(64) }), /unavailable/);
  } finally { f.db.exec('ROLLBACK'); }
  f.db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('legacy', 't', 'legacy-campaign', 'c', 'person@example.invalid', 'failed', 'smtp', '', '', '', '', 'b'.repeat(64), '2026-11-05T12:00:00.000Z');
  f.db.exec('BEGIN');
  try {
    assert.throws(() => captureTokenReference({ ...f.options, token: 'b'.repeat(64) }), /unavailable/);
    assert.equal(f.db.isTransaction, true);
  } finally { f.db.exec('ROLLBACK'); }
  f.db.prepare("UPDATE contacts SET email='changed@example.invalid' WHERE id='c'").run();
  assert.throws(() => f.capture(), /unavailable/);
});

test('captura rejeita job com identificador truncável em NUL', t => {
  const f = fixture(t), extraToken = 'b'.repeat(64), weirdId = Buffer.from([0x6a, 0x00, 0x78]);
  f.db.prepare("INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(CAST(? AS TEXT),?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(weirdId, 't', 'different-campaign', 'c', 'person@example.invalid', 'queued', 'ses', '', '', '', '', extraToken, '2026-11-05T12:00:00.000Z');
  f.db.prepare("INSERT INTO intake_job_consent(job,tenant,contact,epoch_id,purpose_id,created) VALUES(CAST(? AS TEXT),?,?,?,?,?)")
    .run(weirdId, 't', 'c', f.epoch, 'marketing', '2026-11-05T12:00:00.000Z');
  f.db.exec('BEGIN');
  try {
    assert.throws(() => captureTokenReference({ ...f.options, token: extraToken }), /unavailable/);
    assert.throws(() => buildMemoryTokenIndex({ db:f.db, installationId:'i', tenantId:'t', deliveryKey:f.options.deliveryKey, lookupKey:Buffer.alloc(32,8), maxRecords:10, assertFence:()=>true }), /unavailable/);
  }
  finally { f.db.exec('ROLLBACK'); }
});

test('captura e índice rejeitam época histórica com bytes após NUL', t => {
  const f = fixture(t);
  f.db.prepare("INSERT INTO intake_subscription_epochs VALUES('t','c',CAST(? AS TEXT),'other-purpose',0)").run(Buffer.from([0x65, 0x00, 0x78]));
  f.db.exec('BEGIN');
  try {
    assert.throws(() => captureTokenReference(f.options), /unavailable/);
    assert.throws(() => buildMemoryTokenIndex({ db:f.db, installationId:'i', tenantId:'t', deliveryKey:f.options.deliveryKey, lookupKey:Buffer.alloc(32,8), maxRecords:10, assertFence:()=>true }), /unavailable/);
  } finally { f.db.exec('ROLLBACK'); }
});

test('captura aceita até 128 épocas e recusa a 129ª', t => {
  const f = fixture(t);
  const insert = f.db.prepare("INSERT INTO intake_subscription_epochs VALUES('t','c',?,'old',0)");
  for (let i = 0; i < 127; i++) insert.run(`old-${i}`);
  assert.equal(JSON.parse(f.capture().reference.toString('utf8')).consentSnapshot.length, 128);
  insert.run('old-over-limit');
  assert.throws(() => f.capture(), /unavailable/);
});

test('captura e índice aceitam o catálogo aditivo 0009 sem alterar consentimento', t => {
  const f = fixture(t);
  f.db.exec(SUPPRESSION_LOOKUP_SQL);
  const before = f.capture();
  f.db.exec('BEGIN');
  let index;
  try {
    index = buildMemoryTokenIndex({ db:f.db, installationId:'i', tenantId:'t', deliveryKey:f.options.deliveryKey, lookupKey:Buffer.alloc(32,8), maxRecords:10, assertFence:()=>true });
    assert.equal(index.resolve(f.token).deliveryId, before.deliveryId);
    assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(f.epoch).current, 1);
  } finally { index?.close(); f.db.exec('ROLLBACK'); }
});

test('captura aceita catálogo 0010 sem alterar consentimento', t => {
  const f=fixture(t);
  f.db.exec(SUPPRESSION_LOOKUP_SQL+CONSENT_SUPPRESSION_GUARD_SQL);
  assert.ok(f.capture().deliveryId);
  assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(f.epoch).current,1);
});

test('índice experimental consulta referência sem manter conexão principal aberta', t => {
  const f = fixture(t), expected = f.capture();
  const path = f.db.prepare("PRAGMA database_list").all().find(row => row.name === 'main').file;
  const read = new DatabaseSync(path, { readOnly: true });
  let fence = true;
  read.exec('BEGIN');
  let index;
  try {
    index = buildMemoryTokenIndex({ db: read, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => fence });
    read.exec('COMMIT');
  } finally { read.close(); }
  try {
    assert.deepEqual(index.status(), { count: 1, closed: false, durable: false, authenticated: false, httpAcknowledgementPermitted: false });
    const first = index.resolve(f.token);
    assert.equal(first.deliveryId, expected.deliveryId);
    assert.deepEqual(first.reference, expected.reference);
    first.reference.fill(0);
    assert.deepEqual(index.resolve(f.token).reference, expected.reference);
    assert.throws(() => index.resolve('b'.repeat(64)), TokenNotInIndex);
    fence = false;
    assert.throws(() => index.resolve(f.token), /unavailable/);
    fence = true;
    assert.throws(() => index.resolve(f.token), /unavailable/);
    assert.equal(index.status().closed, true);
  } finally { index.close(); }
});

test('compromisso do índice é estável, sensível ao consentimento e não comprova frescor', async t => {
  const f = fixture(t);
  const path = f.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
  chmodSync(path, 0o600);
  let fence = true;
  const options = { db: f.db, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => fence };
  const build = () => { f.db.exec('BEGIN'); try { return buildMemoryTokenIndex(options); } finally { f.db.exec('ROLLBACK'); } };
  const first = build(), same = build();
  const worker = await createIsolatedTokenIndex({ sourcePath: path, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: options.lookupKey, maxRecords: 10, timeoutMs: 10000 });
  try {
    const initial = first.commitment();
    assert.match(initial.digest, /^[a-f0-9]{64}$/);
    assert.deepEqual(initial, same.commitment());
    assert.deepEqual(initial, worker.snapshot());
    assert.equal(initial.authenticated, false);
    assert.equal(initial.fresh, false);
    const reference = first.resolve(f.token).reference; reference.fill(0);
    assert.deepEqual(initial, first.commitment());
    f.regrant();
    const changed = build();
    try { assert.notEqual(changed.commitment().digest, initial.digest); } finally { changed.close(); }
    assert.deepEqual(initial, worker.snapshot());
    fence = false;
    assert.throws(() => first.commitment(), /unavailable/);
  } finally { first.close(); same.close(); await worker.close(); }
  assert.throws(() => worker.snapshot(), /unavailable/);
});

test('índice experimental recusa vínculo legado e nunca publica uma cobertura parcial', t => {
  const f = fixture(t);
  f.db.prepare('INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('legacy', 't', 'legacy-campaign', 'c', 'person@example.invalid', 'failed', 'smtp', '', '', '', '', 'b'.repeat(64), '2026-11-05T12:00:00.000Z');
  f.db.exec('BEGIN');
  try {
    const options = { db: f.db, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => true };
    assert.throws(() => buildMemoryTokenIndex(options), /unavailable/);
    assert.throws(() => buildMemoryTokenIndex({ ...options, maxRecords: 1 }), /unavailable/);
    assert.throws(() => buildMemoryTokenIndex({ ...options, lookupKey: f.options.deliveryKey }), /unavailable/);
    assert.equal(f.db.isTransaction, true);
  } finally { f.db.exec('ROLLBACK'); }
});

test('captura e índice recusam referência acima do limite do receptor', t => {
  const f = fixture(t);
  const insert = f.db.prepare('INSERT INTO intake_subscription_epochs VALUES(?,?,?,?,?)');
  for (let n = 0; n < 127; n++) insert.run('t', 'c', `e${String(n).padStart(3, '0')}${'x'.repeat(120)}`, 'p'.repeat(128), 0);
  assert.throws(() => f.capture(), /unavailable/);
  f.db.exec('BEGIN');
  try {
    assert.throws(() => buildMemoryTokenIndex({ db: f.db, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => true }), /unavailable/);
  } finally { f.db.exec('ROLLBACK'); }
});

test('guarda simulada não comprova que o índice continuou atualizado após nova concessão', t => {
  const f = fixture(t);
  f.db.exec('BEGIN');
  let index;
  try {
    index = buildMemoryTokenIndex({ db: f.db, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => true });
    f.db.exec('COMMIT');
    const before = index.resolve(f.token);
    f.regrant();
    const stale = index.resolve(f.token), current = f.capture();
    assert.equal(stale.deliveryId, before.deliveryId);
    assert.notEqual(stale.deliveryId, current.deliveryId);
    assert.equal(index.status().authenticated, false);
    assert.equal(index.status().httpAcknowledgementPermitted, false);
  } finally { index?.close(); if (f.db.isTransaction) f.db.exec('ROLLBACK'); }
});

test('worker experimental consulta índice isolado sem bloquear a thread principal', async t => {
  const f = fixture(t), expected = f.capture();
  const path = f.db.prepare("PRAGMA database_list").all().find(row => row.name === 'main').file;
  chmodSync(path, 0o600);
  let ticks = 0;
  const heartbeat = setInterval(() => { ticks++; }, 1);
  let index;
  try {
    index = await createIsolatedTokenIndex({ sourcePath: path, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, timeoutMs: 10000 });
    assert.ok(ticks > 0);
    assert.deepEqual(index.status(), { count: 1, closed: false, durable: false, authenticated: false, httpAcknowledgementPermitted: false });
    const found = await index.resolve(f.token);
    assert.equal(found.deliveryId, expected.deliveryId);
    assert.deepEqual(found.reference, expected.reference);
    found.reference.fill(0);
    assert.deepEqual((await index.resolve(f.token)).reference, expected.reference);
    await assert.rejects(index.resolve('b'.repeat(64)), TokenNotInIndex);
    assert.deepEqual((await index.resolve(f.token)).reference, expected.reference);
    f.regrant();
    assert.notEqual((await index.resolve(f.token)).deliveryId, f.capture().deliveryId);
    assert.equal(index.status().authenticated, false);
  } finally { clearInterval(heartbeat); await index?.close(); }
  await assert.rejects(index.resolve(f.token), error => /unavailable/.test(error.message) && !(error instanceof TokenNotInIndex));
});

test('worker experimental rejeita arquivo sem proteção privada', async t => {
  const f = fixture(t);
  const path = f.db.prepare("PRAGMA database_list").all().find(row => row.name === 'main').file;
  chmodSync(path, 0o644);
  await assert.rejects(createIsolatedTokenIndex({ sourcePath: path, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, timeoutMs: 10000 }), /unavailable/);
});

test('worker alimenta coordenador assíncrono e spool journalizado sem conceder ACK', async t => {
  const f = fixture(t);
  const sourcePath = f.db.prepare("PRAGMA database_list").all().find(row => row.name === 'main').file;
  const spoolPath = f.spoolDb.prepare("PRAGMA database_list").all().find(row => row.name === 'main').file;
  chmodSync(sourcePath, 0o600); chmodSync(spoolPath, 0o600);
  const index = await createIsolatedTokenIndex({ sourcePath, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, timeoutMs: 10000 });
  let coordinator, spool;
  try {
    f.spoolDb.exec('BEGIN'); initializeManagedSpoolSchema(f.spoolDb); f.spoolDb.exec('COMMIT');
    createNonceAllocator(f.spoolDb, undefined, 'managed').initialize({ installationId: 'i', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
    f.spoolDb.exec(FRESHNESS_JOURNAL_SCHEMA.head); f.spoolDb.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    const identity = { installationId: 'i', storeId: 'spool', generationId: 'g', epochId: 'e', policyVersion: 'p' };
    const integrityKey = Buffer.alloc(32, 3), assertFence = () => true;
    f.spoolDb.exec('BEGIN');
    const snapshot = computeSpoolCommitment({ db: f.spoolDb, ...identity, integrityKey, assertFence, maxRows: 1000, maxBytes: 1000000 });
    f.spoolDb.exec('ROLLBACK');
    const genesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: snapshot.commitment };
    f.spoolDb.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
    f.detachSpool();
    const state = { state: 'CONFIRMED', version: '0', position: '0', commitment: genesis.commitment };
    const authority = {
      async reserve(r) { if (state.state !== 'CONFIRMED' || state.version !== r.expectedVersion || state.position !== r.previousPosition || state.commitment !== r.previousCommitment) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'PREPARED', operationId: r.operationId }); return { transport: 'RESPONSE_RECEIVED' }; },
      async confirm(r) { if (state.state !== 'PREPARED' || state.operationId !== r.operationId) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'CONFIRMED', version: (BigInt(r.expectedVersion) + 2n).toString(), position: r.position, commitment: r.nextCommitment }); return { transport: 'RESPONSE_RECEIVED' }; },
      async observe(r) { return { transport: 'RESPONSE_RECEIVED', remoteState: state.state === 'PREPARED' && state.operationId === r.operationId ? 'PREPARED' : state.state === 'CONFIRMED' && state.commitment === r.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN' }; },
    };
    const keyProvider = { activeWrite(_i, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2), keyId: purpose, epochId: 'e', proof: 'fixture' }; }, readById(_i, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2) }; } };
    let identityHeld = false, globalHeld = false;
    const withAsyncIdentityLock = async (_id, fn) => { if (identityHeld) throw new Error('busy'); identityHeld = true; try { return await fn({ assertHeld: () => identityHeld }); } finally { identityHeld = false; } };
    const withGlobalLock = async fn => { if (globalHeld) throw new Error('busy'); globalHeld = true; try { return await fn({ assertHeld: () => globalHeld }); } finally { globalHeld = false; } };
    spool = createPrivateAsyncSpool({ spoolPath, authority, assertFence, ...identity, tenantId: 't', integrityKey, genesis, maxRows: 1000, maxBytes: 1000000, maxJournalEntries: 100, maxRecords: 10, maxPayloadBytes: 16384, clock: { now: () => new Date('2026-11-05T12:00:00Z') }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), withAsyncIdentityLock });
    coordinator = createAsyncIntakeCoordinator({ spool, withGlobalLock, resolveToken: index.resolve, verifySns: async () => {} });
    const result = await coordinator.submitUnsubscribe(f.token);
    assert.deepEqual(result, { status: 'persisted', clean: false, httpAcknowledgementPermitted: false });
    assert.equal(state.state, 'CONFIRMED'); assert.equal(state.position, '4');
    await coordinator.close();
    const read = new DatabaseSync(spoolPath, { readOnly: true });
    try {
      const ciphertext = read.prepare('SELECT ciphertext FROM intake_spool_intents').get().ciphertext;
      assert.equal(Buffer.from(ciphertext).includes(Buffer.from(f.token)), false);
      assert.equal(Buffer.from(ciphertext).includes(Buffer.from('person@example.invalid')), false);
    } finally { read.close(); }
  } finally { if (coordinator) await coordinator.close(); else await spool?.close(); await index.close(); }
});

test('índice em memória alimenta coordenador e replay sem leitura principal na recepção', t => {
  const f = fixture(t), newer = f.regrant();
  const source = new DatabaseSync(f.db.prepare("PRAGMA database_list").all().find(row => row.name === 'main').file, { readOnly: true });
  source.exec('BEGIN');
  let index;
  try {
    index = buildMemoryTokenIndex({ db: source, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => true });
    source.exec('COMMIT');
  } finally { source.close(); }
  try {
    const { spoolStore, replay } = replaySetup(f);
    const barrier = { withAttempt(_context, fn) { return fn({ assertFence: () => true }); } };
    const coordinator = createIntakeCoordinatorCore({ barrier, spoolStore, proof: 'fixture', resolveToken: index.resolve, verifySns: async () => {} });
    const result = coordinator.submitUnsubscribe(f.token);
    assert.equal(result.status, 'persisted');
    assert.equal(result.httpAcknowledgementPermitted, false);
    assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newer).current, 1);
    const intent = f.spoolDb.prepare('SELECT id FROM intake_spool_intents').get();
    assert.equal(replay.replay(intent.id).status, 'applied');
    assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newer).current, 0);
    coordinator.close();
  } finally { index.close(); }
});

test('referência capturada antes de nova concessão é colocada em quarentena pelo replay', t => {
  const f = fixture(t), captured = f.capture(), newer = f.regrant();
  const { intent, replay } = replayFixture(f, captured);
  assert.equal(replay.replay(intent.id).status, 'quarantine');
  assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newer).current, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
});

test('identidade ambígua por caixa é recusada na captura e colocada em quarentena no replay', t => {
  const f = fixture(t), captured = f.capture();
  f.db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('other','t','PERSON@example.invalid','Outro','tag','subscribed',1,'fixture','2026-11-05T12:00:00.000Z');
  assert.throws(() => f.capture(), /unavailable/);
  f.db.exec('BEGIN');
  try {
    assert.throws(() => buildMemoryTokenIndex({ db: f.db, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => true }), /unavailable/);
  } finally { f.db.exec('ROLLBACK'); }
  const { intent, replay } = replayFixture(f, captured);
  assert.equal(replay.replay(intent.id).status, 'quarantine');
  assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(f.epoch).current, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
});

test('colisão de endereço entre tenants não invalida o índice do tenant', t => {
  const f = fixture(t);
  f.db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('other-tenant','Outro',0,'{}');
  f.db.prepare('INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)').run('other','other-tenant','PERSON@example.invalid','Outro','tag','subscribed',1,'fixture','2026-11-05T12:00:00.000Z');
  f.db.exec('BEGIN');
  let index;
  try {
    index = buildMemoryTokenIndex({ db: f.db, installationId: 'i', tenantId: 't', deliveryKey: f.options.deliveryKey, lookupKey: Buffer.alloc(32, 8), maxRecords: 10, assertFence: () => true });
    assert.equal(index.resolve(f.token).deliveryId, captureTokenReference(f.options).deliveryId);
  } finally { index?.close(); f.db.exec('ROLLBACK'); }
});

test('referência capturada após reinscrição aplica o link antigo à inscrição atual', t => {
  const f = fixture(t), newer = f.regrant(), captured = f.capture();
  const { intent, replay } = replayFixture(f, captured);
  assert.equal(replay.replay(intent.id).status, 'applied');
  assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newer).current, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 1);
  const effects = f.db.prepare('SELECT epoch_id FROM intake_replay_effects ORDER BY epoch_id').all().map(row => row.epoch_id);
  assert.deepEqual(effects, [f.epoch, newer].sort());
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id=?").get(newer).n, 1);
  assert.equal(replay.replay(intent.id).status, 'already-applied');
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_replay_effects').get().n, 2);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id=?").get(newer).n, 1);
});

test('falha ao registrar efeito da inscrição atual reverte a revogação', t => {
  const f = fixture(t), newer = f.regrant(), captured = f.capture();
  const { intent, replay } = replayFixture(f, captured);
  f.db.exec("CREATE TRIGGER fail_replay_effect BEFORE INSERT ON intake_replay_effects BEGIN SELECT RAISE(ABORT,'effect unavailable'); END");
  assert.throws(() => replay.replay(intent.id), /main replay failed/);
  assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newer).current, 1);
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id=?").get(newer).n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(intent.id).state, 'pending');
});

test('retry após atualizar o retrato não cria conflito nem duplica a revogação', t => {
  const f = fixture(t), first = f.capture();
  const { intent, replay, spoolStore } = replayFixture(f, first);
  assert.equal(replay.replay(intent.id).status, 'applied');
  const refreshed = f.capture();
  assert.notEqual(refreshed.deliveryId, first.deliveryId);
  const retry = spoolStore.persist({ kind: 'unsubscribe', deliveryFields: [refreshed.deliveryId], verifiedDigest: createHash('sha256').update(refreshed.reference).digest(), plaintext: refreshed.reference });
  assert.equal(retry.status, 'persisted');
  assert.equal(replay.replay(retry.id).status, 'applied');
  assert.equal(f.db.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke'").get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM intake_replay_effects').get().n, 1);
  assert.equal(f.spoolDb.prepare('SELECT COUNT(*) n FROM intake_spool_conflicts').get().n, 0);
});

test('captura, spool e replay journalizados mantêm a ordem de uma reinscrição', async t => {
  for (const scenario of ['before-grant', 'after-grant']) {
    const f = fixture(t);
    const before = scenario === 'before-grant' ? f.capture() : null;
    const newer = f.regrant();
    const captured = before || f.capture();
    f.spoolDb.exec('BEGIN'); initializeManagedSpoolSchema(f.spoolDb); f.spoolDb.exec('COMMIT');
    createNonceAllocator(f.spoolDb, undefined, 'managed').initialize({ installationId: 'i', purpose: 'payload', epochId: 'e', prefix: Buffer.from([1, 2, 3, 4]) });
    const executors = [];
    for (const [kind, db, compute] of [['main', f.db, computeMainCommitment], ['spool', f.spoolDb, computeSpoolCommitment]]) {
      db.exec(FRESHNESS_JOURNAL_SCHEMA.head); db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
      const config = { db, installationId: 'i', storeId: kind, generationId: 'g', epochId: 'e', policyVersion: 'p', integrityKey: Buffer.alloc(32, 3), assertFence: () => true, maxRows: 10000, maxBytes: 3000000, maxJournalEntries: 100 };
      db.exec('BEGIN'); const snapshot = compute(config); db.exec('ROLLBACK');
      const genesis = { position: '0', version: '0', commitment: 'a'.repeat(64), snapshot: snapshot.commitment };
      db.prepare('INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)').run(genesis.position, genesis.version, genesis.commitment, genesis.snapshot);
      const state = { state: 'CONFIRMED', version: '0', position: '0', commitment: genesis.commitment };
      const authority = {
        async reserve(r) { if (state.state !== 'CONFIRMED' || state.version !== r.expectedVersion || state.position !== r.previousPosition || state.commitment !== r.previousCommitment) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'PREPARED', operationId: r.operationId }); return { transport: 'RESPONSE_RECEIVED' }; },
        async confirm(r) { if (state.state !== 'PREPARED' || state.operationId !== r.operationId) return { transport: 'UNKNOWN' }; Object.assign(state, { state: 'CONFIRMED', version: (BigInt(r.expectedVersion) + 2n).toString(), position: r.position, commitment: r.nextCommitment }); return { transport: 'RESPONSE_RECEIVED' }; },
        async observe(r) { return { transport: 'RESPONSE_RECEIVED', remoteState: state.state === 'PREPARED' && state.operationId === r.operationId ? 'PREPARED' : state.state === 'CONFIRMED' && state.commitment === r.nextCommitment ? 'CONFIRMED' : 'UNCERTAIN' }; },
      };
      executors.push(createAsyncCommitExecutor({ ...config, genesis, authority, resourceKind: kind }));
    }
    try {
      const clock = { now: () => new Date('2026-11-05T12:00:00Z') };
      const keyProvider = { activeWrite(_i, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2), keyId: purpose, epochId: 'e', proof: 'fixture' }; }, readById(_i, purpose) { return { key: Buffer.alloc(32, purpose === 'payload' ? 1 : 2) }; } };
      let held = false;
      const lock = async (_id, fn) => { if (held) throw new Error('busy'); held = true; try { return await fn({ assertHeld: () => held }); } finally { held = false; } };
      const spoolStore = createSpoolStore({ db: f.spoolDb, installationId: 'i', tenantId: 't', generationId: 'g', policyVersion: 'p', maxRecords: 10, maxPayloadBytes: 16384, clock, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), withAsyncIdentityLock: lock, asyncTransactionRunner: executors[1].run, schemaMode: 'managed' });
      const intent = await spoolStore.persistAsync({ kind: 'unsubscribe', deliveryFields: [captured.deliveryId], verifiedDigest: createHash('sha256').update(captured.reference).digest(), plaintext: captured.reference });
      const replay = createUnsubscribeReplay({ spoolDb: f.spoolDb, mainDb: f.db, spoolStore, installationId: 'i', tenantId: 't', policyVersion: 'p', policy: { allowCurrent: true, allowHistorical: true }, clock, withIdentityLock: (_id, fn) => fn(), withAsyncIdentityLock: lock, mainTransactionRunner: executors[0].run, spoolTransactionRunner: executors[1].run });
      const outcome = await replay.replayAsync(intent.id);
      assert.equal(outcome.status, scenario === 'before-grant' ? 'quarantine' : 'applied');
      assert.equal(outcome.httpAcknowledgementPermitted, false);
      assert.equal(f.db.prepare('SELECT current FROM intake_subscription_epochs WHERE epoch_id=?').get(newer).current, scenario === 'before-grant' ? 1 : 0);
      assert.equal(f.db.prepare('SELECT COUNT(*) n FROM suppressions').get().n, scenario === 'before-grant' ? 0 : 1);
      const ciphertext = f.spoolDb.prepare('SELECT ciphertext FROM intake_spool_intents WHERE id=?').get(intent.id).ciphertext;
      assert.equal(Buffer.from(ciphertext).includes(Buffer.from('person@example.invalid')), false);
      assert.equal(Buffer.from(ciphertext).includes(Buffer.from(f.token)), false);
    } finally { for (const executor of executors) executor.close(); }
  }
});
