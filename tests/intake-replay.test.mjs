import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createHash } from "node:crypto";
import { createSpoolStore } from "../server/intake/spool-store.mjs";
import { createUnsubscribeReplay } from "../server/intake/replay.mjs";
import { createTransactionGuard } from "../server/intake/transaction-guard.mjs";
import { deriveUnsubscribeDeliveryId } from "../server/intake/unsubscribe-delivery-id.mjs";

function fixture(mainPath = ":memory:", spoolPath = ":memory:", transactionRunner) {
  const fixtureDir = mkdtempSync(join(tmpdir(), "posta-replay-fixture-"));
  const spoolDb = new DatabaseSync(spoolPath === ":memory:" ? join(fixtureDir, "spool.sqlite") : spoolPath);
  const mainDb = new DatabaseSync(mainPath === ":memory:" ? join(fixtureDir, "main.sqlite") : mainPath);
  createNonceAllocator(spoolDb).initialize({ installationId: "i", purpose: "payload", epochId: "e", prefix: Buffer.from([1, 2, 3, 4]) });
  const keyProvider = {
    activeWrite(_i, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: purpose, epochId: "e", proof: "fake" }; },
    readById(_i, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2) }; },
  };
  const clock = { now: () => new Date("2026-11-04T12:00:00Z") };
  const lock = (_id, fn) => fn();
  const spoolConfig = { db: spoolDb, installationId: "i", tenantId: "t", generationId: "g", policyVersion: "p", maxRecords: 30, maxPayloadBytes: 2048, clock, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, materialCommitment }) }, withIdentityLock: lock, transactionRunner };
  const spoolStore = createSpoolStore(spoolConfig);
  mainDb.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,email TEXT,status TEXT); CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER); CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT,PRIMARY KEY(tenant,email)); CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id)); CREATE TABLE intake_replay_effects(installation TEXT,tenant TEXT,epoch_id TEXT,purpose_id TEXT,PRIMARY KEY(installation,tenant,epoch_id,purpose_id)); CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT,PRIMARY KEY(installation,intent_id)); INSERT INTO jobs VALUES('j','t','c','historical@example.invalid','queued'); INSERT INTO contacts VALUES('c','t','historical@example.invalid','subscribed',1); INSERT INTO intake_subscription_epochs VALUES('t','c','epoch','purpose',1);");
  mainDb.exec("CREATE TABLE intake_job_consent(job TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,created TEXT); CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT); INSERT INTO intake_job_consent VALUES('j','t','c','epoch','purpose','fixture')");
  const reference = { version: 2, installationId: "i", tenantId: "t", jobId: "j", contactId: "c", email: "historical@example.invalid", subscriptionEpochId: "epoch", purposeId: "purpose", consentSnapshot: [{ epochId: 'epoch', purposeId: 'purpose', active: true }] };
  const persist = (name, ref = reference) => {
    const snapshot = mainDb.prepare("SELECT epoch_id,purpose_id,current FROM intake_subscription_epochs WHERE tenant='t' AND contact='c'").all().map(row => ({ epochId: row.epoch_id, purposeId: row.purpose_id, active: row.current === 1 }));
    const scoped = ref === reference ? { ...ref, consentSnapshot: snapshot } : ref;
    const plaintext = Buffer.from(JSON.stringify(scoped));
    return spoolStore.persist({ kind: "unsubscribe", deliveryFields: [name], verifiedDigest: createHash('sha256').update(plaintext).digest(), plaintext }).id;
  };
  const make = (policy = { allowCurrent: true, allowHistorical: false }, identityLock = lock) => createUnsubscribeReplay({ spoolDb, mainDb, spoolStore, installationId: "i", tenantId: "t", policyVersion: "p", policy, clock, withIdentityLock: identityLock, transactionRunner });
  return { spoolDb, mainDb, spoolStore, spoolConfig, reference, persist, make, close: () => { spoolDb.close(); mainDb.close(); rmSync(fixtureDir, { recursive: true, force: true }); } };
}

test("replay suprime jobs do endereço verificado sem distinguir caixa e preserva outro tenant", () => {
  const f = fixture();
  try {
    f.mainDb.exec("INSERT INTO jobs VALUES('same-address','t','old-contact','HISTORICAL@EXAMPLE.INVALID','queued'); INSERT INTO jobs VALUES('other-tenant','other','old-contact','HISTORICAL@EXAMPLE.INVALID','queued')");
    const id = f.persist('case-insensitive');
    assert.equal(f.make().replay(id).status, 'applied');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='same-address'").get().status, 'suppressed');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='other-tenant'").get().status, 'queued');
  } finally { f.close(); }
});

test("injected guard checks each spool and replay transaction and refuses lost fencing", () => {
  let active;
  let scope;
  let valid = true;
  let transactions = 0;
  let revokeAt = 0;
  const guard = createTransactionGuard({ verifyFence: () => ({ valid, lockHeld: valid, generation: "fixture-fence" }) });
  const runner = (db, operation) => guard.commit(db, active, scope, () => {
    const value = operation();
    transactions++;
    if (transactions === revokeAt) valid = false;
    return value;
  });
  const run = (name, work) => { scope = name; try { return guard.withAttempt(name, (cap) => { active = cap; return work(); }); } finally { active = undefined; } };
  try {
    for (let boundary = 1; boundary <= 4; boundary++) {
      valid = true; transactions = 0; revokeAt = boundary;
      const f = fixture(":memory:", ":memory:", runner);
      try {
        assert.throws(() => run("persist", () => f.persist(`denied-${boundary}`)));
        assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
      } finally { f.close(); }
    }
    valid = true; transactions = 0; revokeAt = 0;
    const f = fixture(":memory:", ":memory:", runner);
    try {
      const id = run("persist", () => f.persist("guarded"));
      assert.equal(transactions, 4);
      transactions = 0; revokeAt = 1;
      assert.throws(() => run("replay", () => f.make().replay(id)));
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "pending");
      valid = true; transactions = 0; revokeAt = 0;
      assert.equal(run("replay", () => f.make().replay(id)).status, "applied");
      assert.equal(transactions, 2);
      assert.throws(() => f.persist("outside-attempt"));
    } finally { f.close(); }
  } finally { guard.close(); }
});

test("spool and replay never roll back or commit a caller-owned transaction", () => {
  const f = fixture();
  try {
    f.spoolDb.exec("CREATE TABLE caller_spool(value INTEGER); BEGIN IMMEDIATE; INSERT INTO caller_spool VALUES(1)");
    assert.throws(() => f.persist("external-spool"), /transaction unavailable/);
    assert.equal(f.spoolDb.isTransaction, true);
    assert.equal(f.spoolDb.prepare("SELECT COUNT(*) n FROM caller_spool").get().n, 1);
    f.spoolDb.exec("ROLLBACK");
    const id = f.persist("external-replay");
    const normalReplay = f.make();
    for (const db of [f.spoolDb, f.mainDb]) {
      db.exec("CREATE TABLE caller_marker(value INTEGER); BEGIN IMMEDIATE; INSERT INTO caller_marker VALUES(1)");
      assert.throws(() => normalReplay.replay(id), /transaction unavailable/);
      assert.equal(db.isTransaction, true);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM caller_marker").get().n, 1);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
      db.exec("ROLLBACK");
    }
    // A callback on the identity lock can open a transaction after entry.
    const replayer = f.make(undefined, (_identity, callback) => {
      f.mainDb.exec("BEGIN IMMEDIATE; INSERT INTO caller_marker VALUES(2)");
      return callback();
    });
    assert.throws(() => replayer.replay(id), /transaction unavailable/);
    assert.equal(f.mainDb.isTransaction, true);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM caller_marker").get().n, 1);
    f.mainDb.exec("ROLLBACK");
    assert.equal(f.make().replay(id).status, "applied");
  } finally { f.close(); }
});

test("retry respeita quarentena do replay após reabertura e preserva duplicatas pendentes e aplicadas", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-quarantine-retry-"));
  const path = join(dir, "spool.sqlite");
  const f = fixture(":memory:", path);
  let reopened;
  try {
    const input = (name, ref) => ({ kind: "unsubscribe", deliveryFields: [name], verifiedDigest: Buffer.alloc(32, 7), plaintext: Buffer.from(JSON.stringify(ref)) });
    const missing = input("absent-job", { ...f.reference, jobId: "missing" });
    const accepted = f.spoolStore.persist(missing);
    // The retry wins the identity lock before replay transitions the row.
    assert.deepEqual(f.spoolStore.persist(missing), { status: "duplicate", id: accepted.id });
    assert.deepEqual(f.make().replay(accepted.id), { status: "quarantine" });
    assert.equal(f.spoolDb.prepare("SELECT COUNT(*) AS n FROM intake_spool_conflicts").get().n, 0);
    assert.throws(() => f.spoolStore.persist(missing), /identity quarantined/);
    assert.throws(() => f.spoolStore.persist({ ...missing, verifiedDigest: Buffer.alloc(32, 9) }), /identity quarantined/);
    reopened = new DatabaseSync(path);
    const other = createSpoolStore({ ...f.spoolConfig, db: reopened });
    assert.throws(() => other.persist(missing), /identity quarantined/);
    assert.equal(reopened.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(accepted.id).state, "quarantine");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 0);

    const valid = input("valid-job", f.reference);
    const pending = f.spoolStore.persist(valid);
    assert.deepEqual(f.spoolStore.persist(valid), { status: "duplicate", id: pending.id });
    assert.deepEqual(f.make().replay(pending.id), { status: "applied" });
    assert.deepEqual(other.persist(valid), { status: "duplicate", id: pending.id });
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 1);
  } finally { reopened?.close(); f.close(); rmSync(dir, { recursive: true }); }
});

test("replay atomiza efeito e marcador e repete sem duplicar", () => {
  const f = fixture();
  try {
    const first = f.persist("token-1");
    assert.equal(f.make().replay(first).status, "applied");
    assert.equal(f.make().replay(first).status, "already-applied");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_effects").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs").get().status, "suppressed");
    assert.equal(f.mainDb.prepare("SELECT consent FROM contacts").get().consent, 1);
    const second = f.persist("token-2");
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(second).status, "applied");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_effects").get().n, 1);
  } finally { f.close(); }
});

test("identidade candidata diferencia novo clique após reinscrição de retry da mesma inscrição", () => {
  const f = fixture();
  try {
    const base = { key: Buffer.alloc(32, 9), installationId: 'i', tenantId: 't', token: 'fixture-old-token' };
    const idFor = consentEpochs => deriveUnsubscribeDeliveryId({ ...base, consentEpochs });
    const history = () => f.mainDb.prepare("SELECT epoch_id AS epochId,purpose_id AS purposeId,current FROM intake_subscription_epochs WHERE tenant='t' AND contact='c'").all().map(row => ({ epochId: row.epochId, purposeId: row.purposeId, active: row.current === 1 }));
    const oldState = [{ epochId: 'epoch', purposeId: 'purpose', active: true }];
    const first = f.persist(idFor(history()));
    assert.equal(f.persist(idFor(history())), first);
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(first).status, 'applied');
    assert.deepEqual(history(), [{ ...oldState[0], active: false }]);
    const retriedAfterApply = f.persist(idFor(history()));
    assert.notEqual(retriedAfterApply, first);
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(retriedAfterApply).status, 'applied');
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_consent_audit WHERE action='revoke'").get().n, 1);
    f.mainDb.exec("DELETE FROM suppressions; UPDATE contacts SET status='subscribed'; INSERT INTO intake_subscription_epochs VALUES('t','c','new-epoch','purpose',1)");
    const newId = idFor(history());
    assert.notEqual(newId, idFor(oldState));
    const next = f.persist(newId);
    assert.notEqual(next, first);
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(next).status, 'applied');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='new-epoch'").get().current, 0);
    assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'unsubscribed');
    assert.notEqual(idFor(history()), newId);
  } finally { f.close(); }
});

test("identidade legada por token não resolve novo clique após reinscrição", () => {
  const f = fixture();
  try {
    const { consentSnapshot: _snapshot, ...oldReference } = f.reference;
    const legacy = { ...oldReference, version: 1 };
    const first = f.persist('same-token', legacy);
    // Model a v1 effect already committed by an older implementation.
    f.mainDb.prepare('INSERT INTO intake_replay_applied VALUES(?,?,?,?)').run('i', first, createHash('sha256').update(JSON.stringify(legacy)).digest(), '2026-11-04T12:00:00Z');
    f.spoolDb.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id=?").run(first);
    f.mainDb.exec("UPDATE intake_subscription_epochs SET current=0");
    f.mainDb.exec("DELETE FROM suppressions; UPDATE contacts SET status='subscribed'; INSERT INTO intake_subscription_epochs VALUES('t','c','new-epoch','purpose',1)");
    assert.equal(f.persist('same-token', legacy), first);
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(first).status, 'already-applied');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='new-epoch'").get().current, 1);
    // This is evidence of an unresolved integration gap, not acceptable
    // behavior for operational ingress or permission to acknowledge a click.
  } finally { f.close(); }
});

test("referência legada sem retrato é colocada em quarentena antes de revogar", () => {
  const f = fixture();
  try {
    const { consentSnapshot: _snapshot, ...oldReference } = f.reference;
    const pending = f.persist('request-before-new-consent', { ...oldReference, version: 1 });
    // A separate action revokes the old epoch and records a fresh grant while
    // this accepted-looking fixture intent is still pending.
    f.mainDb.exec("UPDATE intake_subscription_epochs SET current=0; INSERT INTO intake_subscription_epochs VALUES('t','c','later-epoch','purpose',1)");
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='later-epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
  } finally { f.close(); }
});

test("replay com escopo capturado põe concessão posterior em quarentena sem alterar a inscrição", () => {
  const f = fixture();
  try {
    const snapshot = [{ epochId: 'epoch', purposeId: 'purpose', active: true }];
    const pending = f.persist('scoped-before-new-consent', { ...f.reference, version: 2, consentSnapshot: snapshot });
    f.mainDb.exec("UPDATE intake_subscription_epochs SET current=0; INSERT INTO intake_subscription_epochs VALUES('t','c','later-epoch','purpose',1)");
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='later-epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'subscribed');
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(pending).state, 'quarantine');
  } finally { f.close(); }
});

test("replay com escopo capturado aplica link antigo usado após reinscrição", () => {
  const f = fixture();
  try {
    f.mainDb.exec("UPDATE intake_subscription_epochs SET current=0; INSERT INTO intake_subscription_epochs VALUES('t','c','new-epoch','purpose',1)");
    const snapshot = [{ epochId: 'epoch', purposeId: 'purpose', active: false }, { epochId: 'new-epoch', purposeId: 'purpose', active: true }];
    const pending = f.persist('scoped-after-new-consent', { ...f.reference, version: 2, consentSnapshot: snapshot });
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(pending).status, 'applied');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='new-epoch'").get().current, 0);
    assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, 'unsubscribed');
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(pending).status, 'already-applied');
  } finally { f.close(); }
});

test("replay não aceita endereço atual com bytes adicionais após NUL", () => {
  const f = fixture();
  try {
    const pending = f.persist('nul-after-capture');
    f.mainDb.prepare("UPDATE contacts SET email=CAST(? AS TEXT) WHERE tenant='t' AND id='c'").run(Buffer.concat([Buffer.from(f.reference.email), Buffer.from([0]), Buffer.from('unverified')]));
    assert.equal(f.make().replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("replay não aceita endereço histórico com bytes adicionais após NUL", () => {
  const f = fixture();
  try {
    const pending = f.persist('nul-in-historical-job');
    f.mainDb.prepare("UPDATE jobs SET email=CAST(? AS TEXT) WHERE tenant='t' AND id='j'").run(Buffer.concat([Buffer.from(f.reference.email), Buffer.from([0]), Buffer.from('unverified')]));
    assert.equal(f.make().replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("replay não confunde contato histórico com identificador que contém NUL", () => {
  const f = fixture();
  try {
    const pending = f.persist('nul-in-historical-contact');
    const otherContact = Buffer.from([0x63, 0x00, 0x78]);
    f.mainDb.prepare("UPDATE jobs SET contact=CAST(? AS TEXT) WHERE id='j'").run(otherContact);
    f.mainDb.prepare("UPDATE intake_job_consent SET contact=CAST(? AS TEXT) WHERE job='j'").run(otherContact);
    f.mainDb.prepare("INSERT INTO intake_subscription_epochs VALUES('t',CAST(? AS TEXT),'epoch','purpose',1)").run(otherContact);
    assert.equal(f.make().replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE contact='c' AND epoch_id='epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("replay põe em quarentena época modificada com bytes após NUL", () => {
  const f = fixture();
  try {
    f.mainDb.exec("INSERT INTO intake_subscription_epochs VALUES('t','c','other-epoch','other-purpose',1)");
    const pending = f.persist('nul-in-current-epoch');
    f.mainDb.prepare("UPDATE intake_subscription_epochs SET epoch_id=CAST(? AS TEXT) WHERE epoch_id='other-epoch'").run(Buffer.concat([Buffer.from('other-epoch'), Buffer.from([0, 0x78])]));
    assert.equal(f.make().replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_subscription_epochs WHERE current=1").get().n, 2);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
  } finally { f.close(); }
});

test("replay põe histórico com mais de 128 épocas em quarentena", () => {
  const f = fixture();
  try {
    const pending = f.persist('excess-history');
    const insert = f.mainDb.prepare("INSERT INTO intake_subscription_epochs VALUES('t','c',?,'past',0)");
    for (let i = 0; i < 128; i++) insert.run(`old-${i}`);
    assert.equal(f.make().replay(pending).status, 'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
    assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
  } finally { f.close(); }
});

test("replay põe em quarentena UTF-8 inválido em endereços históricos ou atuais", () => {
  for (const table of ['jobs', 'contacts']) {
    const f = fixture();
    try {
      const pending = f.persist(`invalid-utf8-${table}`);
      f.mainDb.prepare(`UPDATE ${table} SET email=CAST(? AS TEXT) WHERE tenant='t' AND id=?`).run(Buffer.concat([Buffer.from(f.reference.email), Buffer.from([0xff])]), table === 'jobs' ? 'j' : 'c');
      assert.equal(f.make().replay(pending).status, 'quarantine');
      assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM intake_replay_applied').get().n, 0);
    } finally { f.close(); }
  }
});

test("replay com escopo ausente ou histórico incompleto não revoga consentimento", () => {
  for (const snapshot of [[], [{ epochId: 'other', purposeId: 'purpose', active: true }], [{ epochId: 'epoch', purposeId: 'purpose', active: true }, { epochId: 'other', purposeId: 'purpose', active: true }]]) {
    const f = fixture();
    try {
      const pending = f.persist('invalid-scoped-request', { ...f.reference, version: 2, consentSnapshot: snapshot });
      assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(pending).status, 'quarantine');
      assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='epoch'").get().current, 1);
      assert.equal(f.mainDb.prepare('SELECT COUNT(*) n FROM suppressions').get().n, 0);
    } finally { f.close(); }
  }
});

test("identidade candidata é estável por conjunto de épocas e separa token, instalação e tenant", () => {
  const base = { key: Buffer.alloc(32, 9), installationId: 'i', tenantId: 't', token: 'secret-token', consentEpochs: [{ epochId: 'b', purposeId: 'purpose', active: true }, { epochId: 'a', purposeId: 'other', active: false }] };
  const expected = deriveUnsubscribeDeliveryId(base);
  assert.equal(deriveUnsubscribeDeliveryId({ ...base, consentEpochs: [...base.consentEpochs].reverse() }), expected);
  for (const change of [{ token: 'other' }, { tenantId: 'other' }, { installationId: 'other' }, { consentEpochs: [] }]) assert.notEqual(deriveUnsubscribeDeliveryId({ ...base, ...change }), expected);
  assert.doesNotMatch(expected, /secret|purpose/);
  assert.throws(() => deriveUnsubscribeDeliveryId({ ...base, consentEpochs: [base.consentEpochs[0], base.consentEpochs[0]] }), /unavailable/);
  assert.throws(() => deriveUnsubscribeDeliveryId({ ...base, consentEpochs: [base.consentEpochs[0], { ...base.consentEpochs[0], active: false }] }), /unavailable/);
  assert.throws(() => deriveUnsubscribeDeliveryId({ ...base, consentEpochs: [base.consentEpochs[0], { epochId: 'new', purposeId: 'purpose', active: true }] }), /unavailable/);
  assert.throws(() => deriveUnsubscribeDeliveryId({ ...base, consentEpochs: [{ get epochId() { throw new Error('must not run'); }, purposeId: 'purpose', active: true }] }), /unavailable/);
});

test('replay de descadastro bloqueia jobs da mesma identidade sem atingir outro tenant', () => {
  const f=fixture();
  try {
    f.mainDb.exec("INSERT INTO jobs VALUES('old','t','c','old@example.invalid','queued'); INSERT INTO jobs VALUES('other','t','other','other@example.invalid','queued'); INSERT INTO jobs VALUES('cross','other','c','old@example.invalid','queued')");
    assert.equal(f.make().replay(f.persist('token-prior-address')).status,'applied');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='old'").get().status,'suppressed');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='other'").get().status,'queued');
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='cross'").get().status,'queued');
    assert.equal(f.mainDb.prepare("SELECT count(*) n FROM suppressions WHERE email='old@example.invalid'").get().n,0);
  } finally { f.close(); }
});

test("spool aplicado com banco restaurado sem marcador preserva nova inscrição e entra em quarentena", () => {
  const f=fixture(); try {
    const id=f.persist('restored-main');
    assert.equal(f.make({allowCurrent:true,allowHistorical:true}).replay(id).status,'applied');
    f.mainDb.exec("DELETE FROM intake_replay_applied; DELETE FROM suppressions; UPDATE contacts SET status='subscribed'; INSERT INTO intake_subscription_epochs VALUES('t','c','new-after-restore','purpose',1)");
    assert.equal(f.make({allowCurrent:true,allowHistorical:true}).replay(id).status,'quarantine');
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='new-after-restore'").get().current,1);
    assert.equal(f.mainDb.prepare('SELECT status FROM contacts').get().status,'subscribed');
    assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n,0);
    assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n,0);
  } finally { f.close(); }
});

test("replay revoga callback retido depois que o lock termina", () => {
  const f = fixture();
  try {
    const id = f.persist("saved-lock-callback");
    let saved;
    const replayer = f.make(undefined, (_identity, fn) => { saved = fn; return fn(); });
    assert.equal(replayer.replay(id).status, "applied");
    assert.throws(() => saved(), /identity lock unavailable/);
    assert.throws(() => f.persist("another"), /requires reconciliation/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
  } finally { f.close(); }
});

test("outra conexão segurando transação impede replay sem produzir efeitos", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-replay-"));
  const path = join(dir, "main.sqlite");
  const f = fixture(path);
  const other = new DatabaseSync(path);
  try {
    const id = f.persist("locked");
    other.exec("BEGIN IMMEDIATE");
    assert.throws(() => f.make().replay(id), /main replay failed/);
    assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "pending");
    other.exec("ROLLBACK");
    assert.equal(f.make().replay(id).status, "applied");
  } finally { other.close(); f.close(); rmSync(dir, { recursive: true }); }
});

test("duas conexões para o mesmo arquivo não podem compor spool e principal", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-replay-same-"));
  const path = join(dir, "main.sqlite");
  const first = new DatabaseSync(path);
  const second = new DatabaseSync(path);
  try {
    assert.throws(() => createUnsubscribeReplay({ spoolDb: first, mainDb: second, spoolStore: { read() {} }, installationId: "i", tenantId: "t", policyVersion: "p", policy: { allowCurrent: true, allowHistorical: false }, clock: { now: () => new Date() }, withIdentityLock: (_id, fn) => fn() }), /invalid replay configuration/);
  } finally { first.close(); second.close(); rmSync(dir, { recursive: true }); }
});

test("falha no commit spool permite retry pelo marcador; falha no principal desfaz tudo", () => {
  const f = fixture();
  try {
    const first = f.persist("token-1");
    f.mainDb.exec("CREATE TRIGGER fail_marker BEFORE INSERT ON intake_replay_applied BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    assert.throws(() => f.make().replay(first), /main replay failed/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs").get().status, "queued");
    f.mainDb.exec("DROP TRIGGER fail_marker");
    f.spoolDb.exec("CREATE TRIGGER fail_applied BEFORE UPDATE OF state ON intake_spool_intents WHEN NEW.state='applied' BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    assert.throws(() => f.make().replay(first), /spool update failed/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 1);
    f.spoolDb.exec("DROP TRIGGER fail_applied");
    assert.equal(f.make().replay(first).status, "already-applied");
    assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(first).state, "applied");
  } finally { f.close(); }
});

test("referência divergente, política ambígua, conflito e promessa não geram efeito", () => {
  const f = fixture();
  try {
    const wrong = f.persist("wrong", { ...f.reference, email: "other@example.invalid" });
    assert.equal(f.make().replay(wrong).status, "quarantine");
    const unknown = f.persist("unknown");
    assert.equal(f.make({ allowCurrent: false, allowHistorical: false }).replay(unknown).status, "quarantine");
    const asyncIntent = f.persist("async");
    assert.throws(() => f.make({ decide: async () => "allow" }).replay(asyncIntent), /invalid replay configuration/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_applied").get().n, 0);
    const conflict = f.persist("conflict");
    f.spoolStore.persist({ kind: "unsubscribe", deliveryFields: ["conflict"], verifiedDigest: Buffer.alloc(32, 8), plaintext: Buffer.from("not-the-original") });
    assert.throws(() => f.make().replay(conflict), /quarantined/);
    assert.equal(f.spoolStore.status().clean, false);
  } finally { f.close(); }
});

test("endereço histórico diferente da identidade atual entra em quarentena", () => {
  const f = fixture();
  try {
    f.mainDb.exec("INSERT INTO jobs VALUES('j2','t','c','older@example.invalid','queued'); INSERT INTO intake_job_consent VALUES('j2','t','c','epoch','purpose','fixture')");
    const first = f.persist("old-token", { ...f.reference, jobId: "j2", email: "older@example.invalid" });
    const second = f.persist("new-token");
    assert.equal(f.make().replay(first).status, "quarantine");
    assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='j2'").get().status, "queued");
    assert.equal(f.make().replay(second).status, "applied");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM intake_replay_effects").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM jobs WHERE status='suppressed'").get().n, 2);
  } finally { f.close(); }
});

test("referência com chaves duplicadas ou época anterior negada entra em quarentena", () => {
  const f = fixture();
  try {
    const encoded = JSON.stringify(f.reference).replace('"tenantId":"t"', '"tenantId":"other","tenantId":"t"');
    const id = f.spoolStore.persist({ kind: "unsubscribe", deliveryFields: ["duplicate-json"], verifiedDigest: Buffer.alloc(32, 7), plaintext: Buffer.from(encoded) }).id;
    assert.equal(f.make().replay(id).status, "quarantine");
    f.mainDb.exec("UPDATE intake_subscription_epochs SET current=0");
    const old = f.persist("old-epoch");
    assert.equal(f.make().replay(old).status, "quarantine");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions").get().n, 0);
  } finally { f.close(); }
});

test("política explícita aceita link antigo da mesma identidade e suprime inscrição atual", () => {
  const f = fixture();
  try {
    f.mainDb.exec("UPDATE intake_subscription_epochs SET current=0; INSERT INTO intake_subscription_epochs VALUES('t','c','new-epoch','purpose',1); INSERT INTO intake_subscription_epochs VALUES('t','c','other-epoch','other-purpose',1); INSERT INTO jobs VALUES('new-job','t','c','historical@example.invalid','queued')");
    const old = f.persist("old-link-after-new-consent");
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(old).status, "applied");
    assert.equal(f.mainDb.prepare("SELECT status FROM contacts WHERE id='c'").get().status, "unsubscribed");
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM jobs WHERE status='suppressed'").get().n, 2);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) n FROM suppressions WHERE tenant='t' AND email='historical@example.invalid'").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT current FROM intake_subscription_epochs WHERE epoch_id='new-epoch'").get().current, 0);
    assert.equal(f.mainDb.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id='new-epoch'").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT count(*) n FROM intake_consent_audit WHERE action='revoke' AND epoch_id='other-epoch'").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT count(*) n FROM intake_subscription_epochs WHERE current=1").get().n, 0);
    assert.equal(f.make({ allowCurrent: true, allowHistorical: true }).replay(old).status, "already-applied");
  } finally { f.close(); }
});

test("replay exige vínculo exato e reverte revogação se auditoria falha", () => {
  const f=fixture(); try {
    f.mainDb.exec("UPDATE intake_job_consent SET purpose_id='different'");
    const mismatch=f.persist('wrong-binding');
    assert.equal(f.make().replay(mismatch).status,'quarantine');
    assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n,0);
    f.mainDb.exec("UPDATE intake_job_consent SET purpose_id='purpose'; CREATE TRIGGER reject_revoke BEFORE INSERT ON intake_consent_audit BEGIN SELECT RAISE(ABORT,'reject'); END");
    const auditFailure=f.persist('audit-failure');
    assert.throws(()=>f.make().replay(auditFailure),/main replay failed/);
    assert.equal(f.mainDb.prepare('SELECT current FROM intake_subscription_epochs').get().current,1);
    assert.equal(f.mainDb.prepare('SELECT count(*) n FROM suppressions').get().n,0);
    assert.equal(f.mainDb.prepare('SELECT count(*) n FROM intake_replay_applied').get().n,0);
    assert.equal(f.spoolDb.prepare('SELECT state FROM intake_spool_intents WHERE id=?').get(auditFailure).state,'pending');
  } finally { f.close(); }
});

test("corrupção autenticada entra em quarentena sem efeito e não se recupera por retry", () => {
  for (const column of ["ciphertext", "tag", "generation"]) {
    const f = fixture();
    try {
      const id = f.persist(`corrupt-${column}`);
      const original = f.spoolDb.prepare(`SELECT ${column} AS value FROM intake_spool_intents WHERE id=?`).get(id).value;
      const corrupted = column === "generation" ? "changed-generation" : Buffer.from(original);
      if (column !== "generation") corrupted[0] ^= 1;
      f.spoolDb.prepare(`UPDATE intake_spool_intents SET ${column}=? WHERE id=?`).run(corrupted, id);
      assert.deepEqual(f.make().replay(id), { status: "quarantine" });
      assert.equal(f.spoolStore.status().clean, false);
      assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "quarantine");
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM intake_replay_applied").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 0);
      assert.equal(f.mainDb.prepare("SELECT status FROM jobs WHERE id='j'").get().status, "queued");
      f.spoolDb.prepare(`UPDATE intake_spool_intents SET ${column}=? WHERE id=?`).run(original, id);
      assert.throws(() => f.make().replay(id), /identity quarantined/);
    } finally { f.close(); }
  }
});

test("falha de commit da quarentena não retorna sucesso e retry registra quarentena", () => {
  const f = fixture();
  try {
    const id = f.persist("quarantine-failure");
    f.spoolDb.prepare("UPDATE intake_spool_intents SET tag=zeroblob(16) WHERE id=?").run(id);
    f.spoolDb.exec("CREATE TRIGGER fail_quarantine BEFORE UPDATE OF state ON intake_spool_intents WHEN NEW.state='quarantine' BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    assert.throws(() => f.make().replay(id), /spool update failed/);
    assert.equal(f.spoolStore.status().clean, false);
    assert.throws(() => f.persist("blocked-after-uncertain"), /reconciliation/);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM intake_replay_applied").get().n, 0);
    f.spoolDb.exec("DROP TRIGGER fail_quarantine");
    assert.deepEqual(f.make().replay(id), { status: "quarantine" });
    assert.equal(f.spoolStore.status().clean, false);
  } finally { f.close(); }
});

test("corrupção posterior ao efeito preserva o efeito, mas impede estado limpo", () => {
  const f = fixture();
  try {
    const id = f.persist("applied-corrupt");
    assert.equal(f.make().replay(id).status, "applied");
    f.spoolDb.prepare("UPDATE intake_spool_intents SET tag=zeroblob(16) WHERE id=?").run(id);
    assert.deepEqual(f.make().replay(id), { status: "quarantine" });
    assert.equal(f.spoolStore.status().clean, false);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM intake_replay_applied").get().n, 1);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 1);
  } finally { f.close(); }
});

test("quarentena persistida sobrevive ao fechamento e reabertura do spool", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-quarantine-restart-"));
  const path = join(dir, "spool.sqlite");
  let f;
  let reopened;
  try {
    f = fixture(":memory:", path);
    const id = f.persist("restart-corrupt");
    f.spoolDb.prepare("UPDATE intake_spool_intents SET tag=zeroblob(16) WHERE id=?").run(id);
    assert.equal(f.make().replay(id).status, "quarantine");
    f.close();
    f = undefined;
    reopened = new DatabaseSync(path, { readOnly: true });
    assert.equal(reopened.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "quarantine");
  } finally { reopened?.close(); f?.close(); rmSync(dir, { recursive: true }); }
});

test("lock concorrente impede confirmar quarentena e força estado local incerto", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-quarantine-lock-"));
  const path = join(dir, "spool.sqlite");
  let f;
  let other;
  try {
    f = fixture(":memory:", path);
    const id = f.persist("locked-corrupt");
    f.spoolDb.prepare("UPDATE intake_spool_intents SET tag=zeroblob(16) WHERE id=?").run(id);
    other = new DatabaseSync(path);
    other.exec("BEGIN IMMEDIATE");
    assert.throws(() => f.make().replay(id), /spool update failed/);
    assert.equal(f.spoolStore.status().clean, false);
    assert.equal(f.mainDb.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 0);
    other.exec("ROLLBACK");
    assert.equal(f.make().replay(id).status, "quarantine");
    assert.equal(f.spoolDb.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(id).state, "quarantine");
  } finally { other?.close(); f?.close(); rmSync(dir, { recursive: true }); }
});
