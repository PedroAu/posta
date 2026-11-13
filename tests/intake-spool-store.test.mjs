import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";

function setup(overrides = {}) {
  const db = new DatabaseSync(":memory:");
  const allocator = createNonceAllocator(db);
  allocator.initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
  const keyProvider = {
    activeWrite(_installation, purpose) { return { key: Buffer.alloc(32, purpose === "payload" ? 1 : 2), keyId: `${purpose}.v1`, epochId: "epoch", proof: "synthetic" }; },
    readById(_installation, purpose, keyId, epochId) {
      if (purpose !== "payload" || keyId !== "payload.v1" || epochId !== "epoch") throw new Error("unknown key");
      return { key: Buffer.alloc(32, 1) };
    },
  };
  const config = { db, installationId: "fixture", tenantId: "tenant-a", generationId: "gen-1", policyVersion: "policy-1", maxRecords: 5, maxPayloadBytes: 1000, clock: { now: () => new Date("2026-11-04T12:00:00Z") }, keyProvider, attestationVerifier: { verifyWrite: ({ materialCommitment }) => ({ valid: true, materialUnique: true, continuity: true, epochFresh: false, materialCommitment }) }, withIdentityLock: (_id, fn) => fn(), ...overrides };
  return { db, config, store: createSpoolStore(config) };
}

const intent = { kind: "sns", deliveryFields: ["topic", "message"], verifiedDigest: Buffer.alloc(32, 8), plaintext: Buffer.from("private-recipient@example.invalid") };

test("material deve ser separado e o atestado deve vincular o compromisso exato", () => {
  const { db, config } = setup();
  try {
    const sameKey = { ...config.keyProvider, activeWrite(i, purpose) {
      return { ...config.keyProvider.activeWrite(i, purpose), key: Buffer.alloc(32, 1) };
    } };
    assert.throws(() => createSpoolStore({ ...config, keyProvider: sameKey }).persist(intent), /key separation required/);
    const wrongCommitment = { verifyWrite: () => ({ valid: true, materialUnique: true, continuity: true, materialCommitment: Buffer.alloc(32, 42) }) };
    assert.throws(() => createSpoolStore({ ...config, attestationVerifier: wrongCommitment }).persist(intent), /attestation unavailable/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 0);
    assert.equal(db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter[7], 0);
  } finally { db.close(); }
});

test("chave de payload não pode mudar sob o mesmo ID e época, inclusive após reabertura e entre tenants", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    const changed = { ...config.keyProvider, activeWrite(i, purpose) {
      const item = config.keyProvider.activeWrite(i, purpose);
      return purpose === "payload" ? { ...item, key: Buffer.alloc(32, 3) } : item;
    } };
    const reopened = createSpoolStore({ ...config, tenantId: "tenant-b", keyProvider: changed });
    assert.throws(() => reopened.persist({ ...intent, kind: "unsubscribe", deliveryFields: ["other"] }), /key material continuity unavailable/);
    assert.deepEqual(store.read(first.id), intent.plaintext);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    const wrongRead = createSpoolStore({ ...config, keyProvider: { ...config.keyProvider, readById() { return { key: Buffer.alloc(32, 3) }; } } });
    assert.throws(() => wrongRead.read(first.id), /key unavailable/);
  } finally { db.close(); }
});

test("rotação payload com ID, época e material novos preserva leitura histórica", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch-2", prefix: Buffer.from([5, 6, 7, 8]) });
    const rotated = {
      ...config.keyProvider,
      activeWrite(i, purpose) {
        return purpose === "payload" ? { key: Buffer.alloc(32, 3), keyId: "payload.v2", epochId: "epoch-2", proof: "synthetic" } : config.keyProvider.activeWrite(i, purpose);
      },
      readById(i, purpose, id, epoch) {
        return id === "payload.v2" && epoch === "epoch-2" ? { key: Buffer.alloc(32, 3) } : config.keyProvider.readById(i, purpose, id, epoch);
      },
    };
    const reopened = createSpoolStore({ ...config, keyProvider: rotated });
    const second = reopened.persist({ ...intent, deliveryFields: ["topic", "second"] });
    assert.equal(second.status, "persisted");
    assert.deepEqual(reopened.read(first.id), intent.plaintext);
    assert.deepEqual(reopened.read(second.id), intent.plaintext);
    const reused = { ...rotated, activeWrite(i, purpose) {
      return purpose === "payload" ? { key: Buffer.alloc(32, 1), keyId: "payload.v3", epochId: "epoch-3", proof: "synthetic" } : rotated.activeWrite(i, purpose);
    } };
    assert.throws(() => createSpoolStore({ ...config, keyProvider: reused }).persist({ ...intent, deliveryFields: ["topic", "third"] }), /key material reuse forbidden/);
    const all = JSON.stringify(db.prepare("SELECT * FROM intake_material_guards").all());
    assert.equal(all.includes("synthetic"), false);
    assert.equal(all.includes("private-recipient"), false);
  } finally { db.close(); }
});

test("nova geração preserva leitura e deduplicação de eventos da geração anterior", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    const next = createSpoolStore({ ...config, generationId: 'gen-2' });
    assert.deepEqual(next.read(first.id), intent.plaintext);
    assert.equal(next.persist(intent).status, 'duplicate');
    const second = next.persist({ ...intent, deliveryFields: ['topic', 'new-message'] });
    assert.equal(second.status, 'persisted');
    assert.deepEqual(next.read(second.id), intent.plaintext);
    assert.deepEqual(db.prepare('SELECT generation FROM intake_spool_intents ORDER BY generation').all().map(row => row.generation), ['gen-1', 'gen-2']);
    const missingHistorical = { ...config.keyProvider, readById() { throw new Error('historical key unavailable'); } };
    const incomplete = createSpoolStore({ ...config, generationId: 'gen-2', keyProvider: missingHistorical });
    assert.throws(() => incomplete.read(first.id), /key unavailable/);
    assert.throws(() => incomplete.persist({ ...intent, deliveryFields: ['topic', 'third'] }), /historical key integrity unavailable/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM intake_spool_intents').get().n, 2);
  } finally { db.close(); }
});

test("keyId de payload não pode ser reutilizado em outra época, mesmo por outro tenant ou após reabertura", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch-2", prefix: Buffer.from([5, 6, 7, 8]) });
    for (const keyByte of [1, 3]) {
      const provider = { ...config.keyProvider, activeWrite(i, purpose) {
        return purpose === "payload" ? { key: Buffer.alloc(32, keyByte), keyId: "payload.v1", epochId: "epoch-2", proof: "synthetic" } : config.keyProvider.activeWrite(i, purpose);
      } };
      for (const tenantId of ["tenant-a", "tenant-b"]) {
        const reopened = createSpoolStore({ ...config, tenantId, keyProvider: provider });
        assert.throws(() => reopened.persist({ ...intent, deliveryFields: ["topic", `retry-${tenantId}-${keyByte}`] }), /key id epoch reuse forbidden/);
      }
    }
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_material_guards WHERE purpose='payload' AND key_id='payload.v1'").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    assert.deepEqual(createSpoolStore(config).read(first.id), intent.plaintext);
  } finally { db.close(); }
});

test("estado legado com keyId duplicado em épocas distintas é recusado sem escolher vencedor", () => {
  const { db, config, store } = setup();
  try {
    store.persist(intent);
    db.exec("DROP INDEX intake_material_guard_key_id_uniq");
    db.prepare("INSERT INTO intake_material_guards VALUES(?,?,?,?,?)").run("fixture", "payload", "payload.v1", "old-epoch", Buffer.alloc(32, 77));
    assert.throws(() => createSpoolStore(config), /ambiguous key id state requires migration/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_material_guards WHERE purpose='payload' AND key_id='payload.v1'").get().n, 2);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
  } finally { db.close(); }
});

test("índice existente com nome esperado mas sem unicidade é recusado", () => {
  const { db, config } = setup();
  try {
    db.exec("DROP INDEX intake_material_guard_key_id_uniq; CREATE INDEX intake_material_guard_key_id_uniq ON intake_material_guards(installation,purpose,key_id)");
    assert.throws(() => createSpoolStore(config), /key id invariant unavailable/);
  } finally { db.close(); }
});

test("compromisso de payload persiste no disco após reinício e falha fechado em dados legados", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-key-restart-"));
  const path = join(dir, "spool.sqlite");
  const seed = setup();
  let db = new DatabaseSync(path);
  try {
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    const first = createSpoolStore({ ...seed.config, db }).persist(intent);
    db.close();
    db = new DatabaseSync(path);
    const changed = { ...seed.config.keyProvider, activeWrite(i, purpose) {
      const item = seed.config.keyProvider.activeWrite(i, purpose);
      return purpose === "payload" ? { ...item, key: Buffer.alloc(32, 3) } : item;
    } };
    assert.throws(() => createSpoolStore({ ...seed.config, db, keyProvider: changed }).persist(intent), /key material continuity unavailable/);
    const changedEpoch = { ...seed.config.keyProvider, activeWrite(i, purpose) {
      const item = seed.config.keyProvider.activeWrite(i, purpose);
      return purpose === "payload" ? { ...item, epochId: "epoch-other", key: Buffer.alloc(32, 4) } : item;
    } };
    assert.throws(() => createSpoolStore({ ...seed.config, db, keyProvider: changedEpoch }).persist(intent), /key id epoch reuse forbidden/);
    assert.deepEqual(createSpoolStore({ ...seed.config, db }).read(first.id), intent.plaintext);
    db.prepare("DELETE FROM intake_material_guards WHERE purpose='payload'").run();
    assert.throws(() => createSpoolStore({ ...seed.config, db }).persist(intent), /legacy payload key state requires migration/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
  } finally { db.close(); seed.db.close(); rmSync(dir, { recursive: true }); }
});

test("guarda ausente ou incompatível não permite reutilizar keyId histórico em outra época após reabertura", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-key-legacy-"));
  const path = join(dir, "spool.sqlite");
  const seed = setup();
  let db = new DatabaseSync(path);
  try {
    const allocator = createNonceAllocator(db);
    allocator.initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    allocator.initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch-2", prefix: Buffer.from([5, 6, 7, 8]) });
    const first = createSpoolStore({ ...seed.config, db }).persist(intent);
    const guard = db.prepare("SELECT * FROM intake_material_guards WHERE purpose='payload'").get();
    db.prepare("DELETE FROM intake_material_guards WHERE purpose='payload'").run();
    db.close();
    db = new DatabaseSync(path);
    const provider = { ...seed.config.keyProvider, activeWrite(i, purpose) {
      return purpose === "payload" ? { key: Buffer.alloc(32, 3), keyId: "payload.v1", epochId: "epoch-2", proof: "synthetic" } : seed.config.keyProvider.activeWrite(i, purpose);
    } };
    const newIdProvider = { ...provider, activeWrite(i, purpose) {
      return purpose === "payload" ? { ...provider.activeWrite(i, purpose), keyId: "payload.v2" } : provider.activeWrite(i, purpose);
    } };
    const reopened = createSpoolStore({ ...seed.config, db, tenantId: "tenant-b", keyProvider: provider });
    const newId = createSpoolStore({ ...seed.config, db, tenantId: "tenant-b", keyProvider: newIdProvider });
    const snapshot = () => ({ intents: db.prepare("SELECT * FROM intake_spool_intents").all(), guards: db.prepare("SELECT * FROM intake_material_guards").all(), nonces: db.prepare("SELECT * FROM intake_nonce_epochs ORDER BY rowid").all() });
    const before = snapshot();
    assert.throws(() => reopened.persist({ ...intent, deliveryFields: ["topic", "another"] }), /legacy payload key state requires migration/);
    assert.throws(() => newId.persist({ ...intent, deliveryFields: ["topic", "new-id"] }), /legacy payload key state requires migration/);
    assert.deepEqual(snapshot(), before);
    // An existing guard for a different epoch is equally unable to bind the old envelope.
    db.prepare("INSERT INTO intake_material_guards VALUES(?,?,?,?,?)").run(guard.installation, guard.purpose, guard.key_id, "epoch-2", guard.verifier);
    const mismatched = snapshot();
    assert.throws(() => reopened.persist({ ...intent, deliveryFields: ["topic", "another"] }), /legacy payload key state requires migration/);
    assert.throws(() => newId.persist({ ...intent, deliveryFields: ["topic", "new-id"] }), /legacy payload key state requires migration/);
    assert.deepEqual(snapshot(), mismatched);
    // Restore the test fixture's original guard; a distinct ID and key can rotate normally.
    db.prepare("UPDATE intake_material_guards SET epoch_id=? WHERE installation=? AND purpose='payload'").run(guard.epoch_id, guard.installation);
    const rotated = { ...seed.config.keyProvider, activeWrite(i, purpose) {
      return purpose === "payload" ? { key: Buffer.alloc(32, 3), keyId: "payload.v2", epochId: "epoch-2", proof: "synthetic" } : seed.config.keyProvider.activeWrite(i, purpose);
    }, readById(i, purpose, id, epoch) {
      return id === "payload.v2" && epoch === "epoch-2" ? { key: Buffer.alloc(32, 3) } : seed.config.keyProvider.readById(i, purpose, id, epoch);
    } };
    const valid = createSpoolStore({ ...seed.config, db, keyProvider: rotated });
    const second = valid.persist({ ...intent, deliveryFields: ["topic", "valid-rotation"] });
    assert.equal(second.status, "persisted");
    assert.deepEqual(valid.read(first.id), intent.plaintext);
    assert.deepEqual(valid.read(second.id), intent.plaintext);
  } finally { db.close(); seed.db.close(); rmSync(dir, { recursive: true }); }
});

test("material histórico ausente ou guarda adulterada bloqueiam nova chave antes da reserva", () => {
  const { db, config, store } = setup();
  try {
    store.persist(intent);
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch-2", prefix: Buffer.from([5, 6, 7, 8]) });
    const rotated = { ...config.keyProvider, activeWrite(i, purpose) {
      return purpose === "payload" ? { key: Buffer.alloc(32, 3), keyId: "payload.v2", epochId: "epoch-2", proof: "synthetic" } : config.keyProvider.activeWrite(i, purpose);
    } };
    const missing = createSpoolStore({ ...config, keyProvider: { ...rotated, readById() { throw new Error("secret detail"); } } });
    assert.throws(() => missing.persist({ ...intent, deliveryFields: ["topic", "missing-key"] }), /^Error: historical key integrity unavailable$/);
    db.prepare("UPDATE intake_material_guards SET verifier=? WHERE purpose='payload'").run(Buffer.alloc(32, 77));
    const before = db.prepare("SELECT * FROM intake_nonce_epochs ORDER BY rowid").all();
    assert.throws(() => createSpoolStore({ ...config, keyProvider: rotated }).persist({ ...intent, deliveryFields: ["topic", "corrupt-guard"] }), /historical key integrity unavailable/);
    assert.deepEqual(db.prepare("SELECT * FROM intake_nonce_epochs ORDER BY rowid").all(), before);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_material_guards WHERE key_id='payload.v2'").get().n, 0);
  } finally { db.close(); }
});

test("remoção de guarda dentro do lock fake após pré-validação não confirma gravação nem duplicata", () => {
  for (const duplicate of [false, true]) {
    const { db, config, store } = setup();
    try {
      store.persist(intent);
      const attacked = createSpoolStore({ ...config, withIdentityLock: (_id, fn) => {
        db.prepare("DELETE FROM intake_material_guards WHERE purpose='payload'").run();
        return fn();
      } });
      assert.throws(() => attacked.persist(duplicate ? intent : { ...intent, deliveryFields: ["topic", "new"] }), /spool requires reconciliation/);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
      assert.equal(db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter[7], 1);
      assert.equal(attacked.status().clean, false);
    } finally { db.close(); }
  }
});

test("remoção de guarda após conferência do lock é recusada na transação final, sem reutilizar nonce", () => {
  const { db, config, store } = setup();
  try {
    store.persist(intent);
    let commits = 0;
    const wrapped = new Proxy(db, { get(target, name) {
      if (name === "exec") return (sql) => {
        const result = target.exec(sql);
        if (sql === "COMMIT" && ++commits === 2) target.prepare("DELETE FROM intake_material_guards WHERE purpose='payload'").run();
        return result;
      };
      const value = Reflect.get(target, name, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const attacked = createSpoolStore({ ...config, db: wrapped });
    assert.throws(() => attacked.persist({ ...intent, deliveryFields: ["topic", "new"] }), /spool write failed/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    assert.equal(db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter[7], 2);
    assert.throws(() => attacked.persist(intent), /spool requires reconciliation/);
  } finally { db.close(); }
});

test("persiste protegido, autentica leitura e deduplica sem recifrar", () => {
  const { db, store } = setup();
  try {
    const first = store.persist(intent);
    assert.equal(first.status, "persisted");
    assert.deepEqual(store.read(first.id), intent.plaintext);
    assert.deepEqual(store.persist(intent), { status: "duplicate", id: first.id });
    const row = db.prepare("SELECT * FROM intake_spool_intents").get();
    assert.equal(Buffer.from(row.ciphertext).includes(intent.plaintext), false);
    assert.equal(db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter[7], 1);
    assert.equal(store.status().clean, false);
  } finally { db.close(); }
});

test("conflito persiste, quarentena bloqueia identidade e conteúdo adulterado falha fechado", () => {
  const { db, store } = setup();
  try {
    const first = store.persist(intent);
    assert.deepEqual(store.persist({ ...intent, verifiedDigest: Buffer.alloc(32, 9) }), { status: "conflict" });
    assert.equal(store.status().clean, false);
    assert.throws(() => store.persist(intent), /quarantined/);
    assert.equal(db.prepare("SELECT state FROM intake_spool_intents").get().state, "quarantine");
    db.prepare("UPDATE intake_spool_intents SET tag=? WHERE id=?").run(Buffer.alloc(16), first.id);
    assert.throws(() => store.read(first.id), /authentication failed/);
  } finally { db.close(); }
});

test("atestado negado impede reserva e lock ausente bloqueia persistência", () => {
  const { db, config } = setup();
  try {
    const denied = createSpoolStore({ ...config, attestationVerifier: { verifyWrite: () => ({ valid: false, materialUnique: true, continuity: true }) } });
    assert.throws(() => denied.persist(intent), /attestation unavailable/);
    assert.equal(db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter[7], 0);
    const noLock = createSpoolStore({ ...config, withIdentityLock: () => undefined });
    assert.throws(() => noLock.persist(intent), /identity lock unavailable/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 0);
  } finally { db.close(); }
});

test("callback de lock repetido não retorna sucesso nem permite outra gravação", () => {
  const { db, store } = setup({ withIdentityLock: (_id, fn) => {
    const value = fn();
    try { fn(); } catch {}
    return value;
  } });
  try {
    assert.throws(() => store.persist(intent), /identity lock unavailable/);
    // O primeiro commit pode ter ocorrido: a falha não afirma rollback.
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    assert.throws(() => store.persist(intent), /requires reconciliation/);
    assert.equal(store.status().clean, false);
  } finally { db.close(); }
});

test("callback de lock retido após o retorno é revogado", () => {
  let saved;
  const { db, store } = setup({ withIdentityLock: (_id, fn) => { saved = fn; return fn(); } });
  try {
    assert.equal(store.persist(intent).status, "persisted");
    assert.throws(() => saved(), /identity lock unavailable/);
    assert.throws(() => store.persist(intent), /requires reconciliation/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
  } finally { db.close(); }
});

test("falha de escrita não confirma intenção, não reutiliza nonce e bloqueia sessão", () => {
  const { db, store } = setup();
  try {
    db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON intake_spool_intents BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
    assert.throws(() => store.persist(intent), /^Error: spool write failed$/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 0);
    assert.equal(db.prepare("SELECT counter FROM intake_nonce_epochs").get().counter[7], 1);
    assert.throws(() => store.persist(intent), /requires reconciliation/);
  } finally { db.close(); }
});

test("identidade SNS de outro tenant entra em conflito sem revelar id ou payload", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    const foreign = createSpoolStore({ ...config, tenantId: "tenant-b" });
    assert.deepEqual(foreign.persist(intent), { status: "conflict" });
    assert.throws(() => foreign.read(first.id), /intent unavailable/);
    assert.equal(store.status().clean, false);
  } finally { db.close(); }
});

test("falha de reserva bloqueia a sessão até reconciliação", () => {
  const { db, store } = setup();
  try {
    db.exec("DELETE FROM intake_nonce_epochs");
    assert.throws(() => store.persist(intent), /nonce reservation requires reconciliation/);
    assert.throws(() => store.persist(intent), /spool requires reconciliation/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 0);
  } finally { db.close(); }
});

test("erros de autoridade não expõem seus detalhes", () => {
  const { db, config } = setup();
  try {
    const badKey = createSpoolStore({ ...config, keyProvider: { ...config.keyProvider, activeWrite() { throw new Error("synthetic secret"); } } });
    assert.throws(() => badKey.persist(intent), /^Error: key unavailable$/);
    const badAttestation = createSpoolStore({ ...config, attestationVerifier: { verifyWrite() { throw new Error("synthetic proof"); } } });
    assert.throws(() => badAttestation.persist(intent), /^Error: attestation unavailable$/);
  } finally { db.close(); }
});

test("descadastro com mesmo token não mistura tenants nem identidade SNS", () => {
  const { db, config, store } = setup();
  try {
    const unsubscribe = { ...intent, kind: "unsubscribe", deliveryFields: ["token"] };
    const first = store.persist(unsubscribe);
    const foreign = createSpoolStore({ ...config, tenantId: "tenant-b" });
    const second = foreign.persist(unsubscribe);
    assert.equal(first.status, "persisted");
    assert.equal(second.status, "persisted");
    assert.notEqual(first.id, second.id);
    assert.deepEqual(store.persist(unsubscribe), { status: "duplicate", id: first.id });
    assert.equal(store.status().clean, false);
    assert.throws(() => store.persist({ ...intent, kind: "sns_delivery" }), /invalid intent/);
  } finally { db.close(); }
});

test("rotação de chave dedup, material alterado e mudança de época são bloqueados após reabertura", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    for (const change of ["key", "keyId", "epochId"]) {
      const provider = {
        ...config.keyProvider,
        activeWrite(installation, purpose) {
          const item = config.keyProvider.activeWrite(installation, purpose);
          if (purpose !== "dedup") return item;
          return { ...item, ...(change === "key" ? { key: Buffer.alloc(32, 3) } : {}), ...(change === "keyId" ? { keyId: "dedup.v2" } : {}), ...(change === "epochId" ? { epochId: "epoch-2" } : {}) };
        },
      };
      const reopened = createSpoolStore({ ...config, keyProvider: provider });
      assert.throws(() => reopened.persist(intent), /dedup rotation requires migration/);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    }
    assert.deepEqual(createSpoolStore(config).persist(intent), { status: "duplicate", id: first.id });
  } finally { db.close(); }
});

test("spool legado sem âncora de identidade não aceita gravação ou migração silenciosa", () => {
  const { db, config, store } = setup();
  try {
    store.persist(intent);
    db.exec("DELETE FROM intake_dedup_key_guards");
    assert.throws(() => createSpoolStore(config).persist(intent), /legacy dedup state requires migration/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
  } finally { db.close(); }
});

test("duplicata com envelope corrompido entra em quarentena sem confirmar sucesso", () => {
  const { db, store } = setup();
  try {
    const first = store.persist(intent);
    db.prepare("UPDATE intake_spool_intents SET tag=? WHERE id=?").run(Buffer.alloc(16), first.id);
    assert.throws(() => store.persist(intent), /identity quarantined/);
    assert.equal(store.status().clean, false);
    assert.equal(db.prepare("SELECT state FROM intake_spool_intents WHERE id=?").get(first.id).state, "quarantine");
    assert.throws(() => store.persist(intent), /identity quarantined/);
  } finally { db.close(); }
});

test("processos concorrentes não criam dois espaços de dedup com chaves diferentes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-dedup-key-test-"));
  const path = join(dir, "fixture.sqlite");
  try {
    const db = new DatabaseSync(path);
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    db.close();
    const moduleUrl = new URL("../server/intake/spool-store.mjs", import.meta.url).href;
    const script = `
      import { DatabaseSync } from "node:sqlite";
      import { createSpoolStore } from ${JSON.stringify(moduleUrl)};
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout=5000");
      const byte = Number(process.argv[2]);
      const keyProvider = {
        activeWrite(_installation, purpose) { return {key:Buffer.alloc(32,purpose === "dedup" ? byte : 1),keyId:purpose + ".v1",epochId:"epoch",proof:"synthetic"}; },
        readById() { return {key:Buffer.alloc(32,1)}; }
      };
      try {
        const store = createSpoolStore({db,installationId:"fixture",tenantId:"tenant-a",generationId:"g",policyVersion:"p",maxRecords:10,maxPayloadBytes:100,clock:{now:()=>new Date()},keyProvider,attestationVerifier:{verifyWrite:({materialCommitment})=>({valid:true,materialUnique:true,continuity:true,materialCommitment})},withIdentityLock:(_id, fn)=>fn()});
        const result = store.persist({kind:"sns",deliveryFields:["topic","message"],verifiedDigest:Buffer.alloc(32,8),plaintext:Buffer.from("synthetic")});
        process.stdout.write(result.status);
      } catch (error) { process.stdout.write(error.message); }
      finally { db.close(); }
    `;
    const run = (byte) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", script, path, String(byte)], { stdio: ["ignore", "pipe", "pipe"] });
      let output = "";
      let errors = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { errors += chunk; });
      child.on("error", reject);
      child.on("close", (code) => code === 0 ? resolve(output) : reject(new Error(errors)));
    });
    const results = await Promise.all([run(2), run(3)]);
    assert.deepEqual(results.sort(), ["dedup rotation requires migration", "persisted"].sort());
    const verify = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM intake_dedup_key_guards").get().n, 1);
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    } finally { verify.close(); }
  } finally { rmSync(dir, { recursive: true }); }
});

test("processos concorrentes não vinculam o mesmo keyId de payload a épocas distintas", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-payload-id-race-"));
  const path = join(dir, "fixture.sqlite");
  try {
    const db = new DatabaseSync(path);
    const allocator = createNonceAllocator(db);
    allocator.initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch-a", prefix: Buffer.from([1, 2, 3, 4]) });
    allocator.initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch-b", prefix: Buffer.from([5, 6, 7, 8]) });
    db.close();
    const moduleUrl = new URL("../server/intake/spool-store.mjs", import.meta.url).href;
    const code = `import { DatabaseSync } from "node:sqlite";
      import { createSpoolStore } from ${JSON.stringify(moduleUrl)};
      const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA busy_timeout=5000");
      const epoch = process.argv[2]; const n = epoch === "epoch-a" ? 1 : 3;
      const keyProvider = { activeWrite(_i,p) { return {key:Buffer.alloc(32,p === "dedup" ? 2 : n),keyId:p + ".v1",epochId:p === "dedup" ? "dedup-epoch" : epoch,proof:"fixture"}; }, readById(_i,_p,_id,oldEpoch) { return {key:Buffer.alloc(32,oldEpoch === "epoch-a" ? 1 : 3)}; } };
      try { const store = createSpoolStore({db,installationId:"fixture",tenantId:epoch,generationId:"g",policyVersion:"p",maxRecords:10,maxPayloadBytes:100,clock:{now:()=>new Date()},keyProvider,attestationVerifier:{verifyWrite:({materialCommitment})=>({valid:true,materialUnique:true,continuity:true,materialCommitment})},withIdentityLock:(_id,fn)=>fn()});
        process.stdout.write(store.persist({kind:"unsubscribe",deliveryFields:[epoch],verifiedDigest:Buffer.alloc(32,8),plaintext:Buffer.from("fixture")}).status);
      } catch (error) { process.stdout.write(error.message); } finally { db.close(); }`;
    const run = (epoch) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", code, path, epoch], { stdio: ["ignore", "pipe", "pipe"] });
      let output = ""; let errors = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { errors += chunk; });
      child.on("error", reject);
      child.on("close", (status) => status === 0 ? resolve(output) : reject(new Error(errors)));
    });
    assert.deepEqual((await Promise.all([run("epoch-a"), run("epoch-b")])).sort(), ["key id epoch reuse forbidden", "persisted"].sort());
    const verify = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM intake_material_guards WHERE purpose='payload' AND key_id='payload.v1'").get().n, 1);
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM intake_spool_intents").get().n, 1);
    } finally { verify.close(); }
  } finally { rmSync(dir, { recursive: true }); }
});

test("diagnóstico autentica somente envelopes presentes e não libera cutover", () => {
  const { db, config, store } = setup();
  try {
    const first = store.persist(intent);
    const other = createSpoolStore({ ...config, tenantId: "tenant-b" });
    const second = other.persist({ ...intent, kind: "unsubscribe", deliveryFields: ["other-token"] });
    assert.deepEqual(store.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
    db.prepare("UPDATE intake_spool_intents SET state='applied' WHERE id IN (?,?)").run(first.id, second.id);
    assert.deepEqual(store.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
    const noKey = createSpoolStore({ ...config, keyProvider: { ...config.keyProvider, readById() { throw new Error("secret"); } } });
    assert.deepEqual(noKey.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: false, clean: false });
    assert.deepEqual(noKey.status(), { clean: false });
    db.prepare("UPDATE intake_spool_intents SET tag=zeroblob(16) WHERE id=?").run(second.id);
    assert.deepEqual(store.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: false, clean: false });
  } finally { db.close(); }
});

test("incerteza sem registro nunca libera estado limpo em outra instância ou processo", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-spool-uncertain-"));
  const path = join(dir, "spool.sqlite");
  const seed = setup();
  const db = new DatabaseSync(path);
  let other;
  try {
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    const config = { ...seed.config, db };
    const store = createSpoolStore(config);
    db.exec("CREATE TRIGGER fail_insert BEFORE INSERT ON intake_spool_intents BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
    assert.throws(() => store.persist(intent), /spool write failed/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM intake_spool_intents").get().n, 0);
    other = new DatabaseSync(path);
    const reopened = createSpoolStore({ ...config, db: other });
    assert.deepEqual(reopened.status(), { clean: false });
    assert.deepEqual(reopened.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: true, clean: false });
    db.exec("BEGIN IMMEDIATE");
    assert.deepEqual(reopened.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: false, clean: false });
    db.exec("ROLLBACK");
    const moduleUrl = new URL("../server/intake/spool-store.mjs", import.meta.url).href;
    const code = `import { DatabaseSync } from "node:sqlite";
      import { createSpoolStore } from ${JSON.stringify(moduleUrl)};
      const db = new DatabaseSync(process.argv[1]);
      const store = createSpoolStore({ db, installationId:"fixture", tenantId:"tenant-a", generationId:"gen-1", policyVersion:"policy-1", maxRecords:5, maxPayloadBytes:1000, clock:{now:()=>new Date()}, keyProvider:{activeWrite(){},readById(){throw new Error("unavailable")}}, attestationVerifier:{verifyWrite(){}}, withIdentityLock:(_id,fn)=>fn() });
      process.stdout.write(JSON.stringify(store.status())); db.close();`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", code, path], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), { clean: false });
  } finally { other?.close(); db.close(); seed.db.close(); rmSync(dir, { recursive: true }); }
});

test("falha ao gravar quarentena continua bloqueada e detectável em nova conexão", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-spool-quarantine-"));
  const path = join(dir, "spool.sqlite");
  const seed = setup();
  const db = new DatabaseSync(path);
  let other;
  try {
    createNonceAllocator(db).initialize({ installationId: "fixture", purpose: "payload", epochId: "epoch", prefix: Buffer.from([1, 2, 3, 4]) });
    const config = { ...seed.config, db };
    const store = createSpoolStore(config);
    const first = store.persist(intent);
    db.prepare("UPDATE intake_spool_intents SET tag=zeroblob(16) WHERE id=?").run(first.id);
    db.exec("CREATE TRIGGER fail_quarantine BEFORE INSERT ON intake_spool_conflicts BEGIN SELECT RAISE(ABORT,'synthetic'); END");
    assert.throws(() => store.persist(intent), /spool write failed/);
    assert.deepEqual(store.status(), { clean: false });
    other = new DatabaseSync(path);
    const reopened = createSpoolStore({ ...config, db: other });
    assert.deepEqual(reopened.status(), { clean: false });
    assert.deepEqual(reopened.inspectPresentEnvelopes(), { presentEnvelopesAuthenticated: false, clean: false });
  } finally { other?.close(); db.close(); seed.db.close(); rmSync(dir, { recursive: true }); }
});
