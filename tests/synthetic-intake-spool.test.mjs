import test from "node:test";
import assert from "node:assert/strict";
import { linkSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import net from "node:net";
import { frame, fixturePaths, makeFixture, openHarness, unsubscribeKey } from "./helpers/synthetic-intake-spool.mjs";

const payload = (text) => Buffer.from(text, "utf8");
const open = (fixture, installation = "fixture-installation", create = false) => openHarness({
  fixture, installation, create,
});
const sns = (topic = "fake-topic-a", messageId = "fake-message-1", content = "fake-payload") => ({
  tenant: "fixture-tenant-a", recipient: "recipient-a", kind: "sns", eventType: "notification", topic, messageId, payload: payload(content),
});

test("frame v1 usa comprimento u32 big endian, bytes exatos e HMAC conhecido", () => {
  const key = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
  const encoded = frame("posta/unsubscribe-dedup/v1", "inst", payload("é"));
  assert.equal(encoded.toString("hex"), "0000001a706f7374612f756e7375627363726962652d64656475702f763100000004696e737400000002c3a9");
  // Independent golden vector generated using openssl dgst -sha256 -mac HMAC.
  assert.equal(unsubscribeKey(key, "inst", payload("é")), "677ed8a77e2f6b93345aa35fac907f006dde404f001c3926b379c3b25a55a7d5");
  assert.notDeepEqual(frame("ab", "c"), frame("a", "bc"));
  assert.equal(frame(Buffer.alloc(255)).subarray(0, 4).toString("hex"), "000000ff");
  assert.equal(frame(Buffer.alloc(256)).subarray(0, 4).toString("hex"), "00000100");
  assert.notDeepEqual(frame("domain-1", "a"), frame("domain-2", "a"));
  assert.notEqual(unsubscribeKey(key, "inst", payload("Token")), unsubscribeKey(key, "inst", payload("token")));
  assert.notEqual(unsubscribeKey(key, "inst", payload("é")), unsubscribeKey(key, "inst", payload("e\u0301")));
  assert.throws(() => unsubscribeKey(key, "", payload("x")));
});

test("spool SNS confirma deduplicação, conflito e separação de tópicos após reinício", () => {
  const fixture = makeFixture();
  let h;
  try {
    h = open(fixture, "installation-a", true);
    const first = h.record(sns());
    assert.equal(first.accepted, true);
    assert.deepEqual(h.record(sns()), { accepted: true, duplicate: true, id: first.id });
    assert.equal(h.record(sns("fake-topic-b")).duplicate, false);
    assert.deepEqual(h.record({ ...sns(), eventType: "confirmation" }), { accepted: true, duplicate: true, id: first.id });
    assert.deepEqual(h.record(sns("fake-topic-a", "fake-message-1", "different")), { accepted: false, conflict: true });
    assert.equal(h.inspect("intentCount").n, 2);
    assert.equal(h.inspect("conflictCount").n, 1);
    assert.equal(h.clean(), false);
    assert.deepEqual(h.record(sns()), { accepted: false, conflict: true });
    assert.throws(() => h.replay(first.id, { recipient: "recipient-a" }), /conflict/);
    const other = h.record(sns("fake-topic-b"));
    assert.equal(other.accepted, true);
    assert.equal(h.replay(other.id, { recipient: "recipient-a" }).applied, true);
    assert.equal(h.inspect("spoolIntegrity").integrity_check, "ok");
    h.close(); h = undefined;
    h = open(fixture, "installation-a");
    assert.deepEqual(h.record(sns()), { accepted: false, conflict: true });
    assert.throws(() => h.replay(first.id, { recipient: "recipient-a" }), /conflict/);
    assert.equal(h.clean(), false);
    h.injectFailure("invalid-version");
    h.close(); h = undefined;
    assert.throws(() => open(fixture, "installation-b"), /identity or version/);
    assert.throws(() => open(fixture, "installation-a"), /identity or version/);
  } finally { h?.close(); fixture.dispose(); }
});

test("token e chave efêmera não aparecem no spool nem em logs; isolamento de organização", () => {
  const fixture = makeFixture();
  let h;
  const logged = [];
  const original = console.log;
  console.log = (...args) => logged.push(args.join(" "));
  try {
    h = open(fixture, "installation-a", true);
    const token = payload("synthetic-secret-token-39");
    const intent = h.record({ tenant: "tenant-a", recipient: "synthetic-recipient", kind: "unsubscribe", key: fixture.key, token, payload: payload("not-stored-fake-payload") });
    const second = h.record({ tenant: "tenant-b", recipient: "synthetic-recipient", kind: "unsubscribe", key: fixture.key, token: payload("other-token"), payload: payload("another") });
    assert.equal(intent.accepted, true);
    h.replay(intent.id, { recipient: "synthetic-recipient" });
    h.replay(second.id, { recipient: "synthetic-recipient" });
    assert.deepEqual(h.inspect("suppressionTenants").map((row) => row.tenant), ["tenant-a", "tenant-b"]);
    assert.equal(h.clean(), true);
    h.close(); h = undefined;
    for (const file of [fixturePaths(fixture).spoolPath, `${fixturePaths(fixture).spoolPath}-wal`]) {
      try {
        const bytes = readFileSync(file);
        assert.equal(bytes.includes(token), false);
        assert.equal(bytes.includes(fixture.key), false);
        assert.equal(bytes.includes(payload("not-stored-fake-payload")), false);
      } catch (err) { if (err.code !== "ENOENT") throw err; }
    }
    assert.equal(logged.join("").includes("synthetic-secret-token-39"), false);
  } finally { console.log = original; h?.close(); fixture.dispose(); }
});

for (const point of ["before-main-commit", "after-main-commit", "before-spool-commit", "after-spool-commit"]) {
  test(`replay recupera fronteira ${point} sem efeito duplicado`, () => {
    const fixture = makeFixture();
    let h;
    try {
      h = open(fixture, "installation-a", true);
      const item = h.record(sns());
      assert.throws(() => h.replay(item.id, { recipient: "recipient-a", inject: point }), /injected failure/);
      if (point === "before-main-commit") {
        assert.equal(h.inspect("appliedCount").n, 0);
        assert.equal(h.inspect("suppressionCount").n, 0);
      }
      h.close(); h = undefined;
      h = open(fixture, "installation-a");
      assert.throws(() => h.replay(item.id, { recipient: "different-recipient" }), /unavailable/);
      h.replay(item.id, { recipient: "recipient-a" });
      h.replay(item.id, { recipient: "recipient-a" });
      assert.equal(h.inspect("appliedCount").n, 1);
      assert.equal(h.inspect("suppressionCount").n, 1);
      assert.equal(h.inspect("intentState", item.id).state, "applied");
      assert.equal(h.clean(), true);
      assert.equal(h.inspect("mainIntegrity").integrity_check, "ok");
    } finally { h?.close(); fixture.dispose(); }
  });
}

test("digest divergente põe em quarentena sem sobrescrever efeito e falhas fecham", () => {
  const fixture = makeFixture();
  let h;
  try {
    h = open(fixture, "installation-a", true);
    const item = h.record(sns());
    h.injectFailure("wrong-applied-digest", item.id);
    assert.deepEqual(h.replay(item.id, { recipient: "recipient-a" }), { applied: false, quarantine: true });
    assert.equal(h.inspect("appliedDigest").payload_digest, "wrong-digest");
    assert.equal(h.inspect("suppressionCount").n, 0);
    assert.equal(h.clean(), false);
    assert.throws(() => h.replay(item.id, { recipient: "recipient-a" }), /unavailable/);
    assert.throws(() => h.record({ tenant: "a", kind: "unknown", payload: payload("x") }));
    assert.throws(() => h.record(sns("", "fake")));
    assert.throws(() => h.record({ ...sns(), eventType: "unexpected" }));
    assert.throws(() => h.injectFailure("invalid-state"));
    assert.throws(() => h.injectFailure("invalid-kind"));
  } finally { h?.close(); fixture.dispose(); }
});

test("crash antes e após commit do spool não confirma intenção perdida ou duplica", () => {
  const fixture = makeFixture();
  let h;
  try {
    h = open(fixture, "installation-a", true);
    assert.throws(() => h.record({ ...sns(), inject: "before-spool-commit" }), /injected/);
    assert.equal(h.inspect("intentCount").n, 0);
    assert.throws(() => h.record({ ...sns(), inject: "after-spool-commit" }), /injected/);
    h.close(); h = undefined;
    h = open(fixture, "installation-a");
    const duplicate = h.record(sns());
    assert.equal(duplicate.duplicate, true);
    assert.equal(h.inspect("intentCount").n, 1);
    assert.equal(h.clean(), false);
  } finally { h?.close(); fixture.dispose(); }
});

test("falha SQLite antes de commit não retorna aceitação e mantém spool limpo", () => {
  const fixture = makeFixture();
  let h;
  try {
    h = open(fixture, "installation-a", true);
    h.injectFailure("refuse-intent");
    assert.throws(() => h.record(sns()), /controlled failure/);
    assert.equal(h.inspect("intentCount").n, 0);
    assert.equal(h.clean(), true);
    assert.equal(h.inspect("spoolIntegrity").integrity_check, "ok");
  } finally { h?.close(); fixture.dispose(); }
});

test("instalações com mesmo identificador SNS têm bancos e efeitos isolados", () => {
  const a = makeFixture();
  const b = makeFixture();
  let ha;
  let hb;
  try {
    ha = open(a, "installation-a", true);
    hb = open(b, "installation-b", true);
    const ia = ha.record(sns());
    const ib = hb.record({ ...sns(), recipient: "recipient-b" });
    assert.notEqual(ia.id, ib.id);
    ha.replay(ia.id, { recipient: "recipient-a" });
    assert.equal(hb.inspect("suppressionCount").n, 0);
    assert.equal(hb.clean(), false);
    assert.throws(() => hb.replay(ia.id, { recipient: "recipient-a" }), /unavailable/);
    hb.replay(ib.id, { recipient: "recipient-b" });
    assert.equal(hb.inspect("suppressionRecipient").recipient, "recipient-b");
  } finally { ha?.close(); hb?.close(); a.dispose(); b.dispose(); }
});

test("harness não abre sockets ou faz fetch durante registro e replay", () => {
  const fixture = makeFixture();
  const originalConnect = net.Socket.prototype.connect;
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let h;
  net.Socket.prototype.connect = function forbiddenConnect() { calls++; throw new Error("network forbidden"); };
  globalThis.fetch = () => { calls++; throw new Error("network forbidden"); };
  try {
    h = open(fixture, "installation-a", true);
    const item = h.record({ ...sns(), recipient: "synthetic-recipient" });
    h.replay(item.id, { recipient: "synthetic-recipient" });
    assert.equal(calls, 0);
  } finally {
    net.Socket.prototype.connect = originalConnect;
    globalThis.fetch = originalFetch;
    h?.close(); fixture.dispose();
  }
});

test("rejeita caminhos fora da fixture e destrói chave efêmera no cleanup", () => {
  const fixture = makeFixture();
  const key = fixture.key;
  try {
    assert.throws(() => openHarness({ fixture: {}, installation: "x", create: true }));
    assert.equal("spoolPath" in fixture, false);
  } finally { fixture.dispose(); }
  assert.deepEqual(key, Buffer.alloc(32));
});

test("recusa bancos preexistentes, hardlinks entre fixtures e symlinks", () => {
  const a = makeFixture();
  const b = makeFixture();
  const preexisting = makeFixture();
  let source;
  let target;
  try {
    writeFileSync(fixturePaths(preexisting).spoolPath, "unowned");
    assert.throws(() => open(preexisting, "same", true), /alias or replacement/);
    assert.equal(readFileSync(fixturePaths(preexisting).spoolPath, "utf8"), "unowned");
    source = open(a, "same", true); source.close(); source = undefined;
    target = open(b, "same", true); target.close(); target = undefined;
    unlinkSync(fixturePaths(b).spoolPath);
    linkSync(fixturePaths(a).spoolPath, fixturePaths(b).spoolPath);
    assert.throws(() => open(b, "same"), /alias or replacement/);
    unlinkSync(fixturePaths(b).spoolPath);
    symlinkSync(fixturePaths(a).spoolPath, fixturePaths(b).spoolPath);
    assert.throws(() => open(b, "same"), /alias or replacement/);
    unlinkSync(fixturePaths(b).spoolPath);
    source = open(a, "same");
    assert.equal(source.inspect("intentCount").n, 0);
  } finally { source?.close(); target?.close(); a.dispose(); b.dispose(); unlinkSync(fixturePaths(preexisting).spoolPath); preexisting.dispose(); }
});

test("cleanup recusa apagar arquivo substituto", () => {
  const fixture = makeFixture();
  const path = fixturePaths(fixture).spoolPath;
  const original = `${path}.original`;
  const h = open(fixture, "same", true);
  h.close();
  try {
    renameSync(path, original);
    writeFileSync(path, "replacement");
    assert.throws(() => fixture.dispose(), /alias or replacement/);
    assert.equal(readFileSync(path, "utf8"), "replacement");
  } finally {
    unlinkSync(path);
    renameSync(original, path);
    fixture.dispose();
  }
});

test("detecta substituição ou hardlink criado após abertura antes de registrar e replay", () => {
  const fixture = makeFixture();
  let h;
  const original = `${fixturePaths(fixture).spoolPath}.original`;
  const alias = `${fixturePaths(fixture).spoolPath}.alias`;
  try {
    h = open(fixture, "same", true);
    const intent = h.record(sns());
    linkSync(fixturePaths(fixture).spoolPath, alias);
    assert.throws(() => h.replay(intent.id, { recipient: "recipient-a" }), /alias or replacement/);
    unlinkSync(alias);
    renameSync(fixturePaths(fixture).spoolPath, original);
    writeFileSync(fixturePaths(fixture).spoolPath, "replacement");
    assert.throws(() => h.record(sns()), /alias or replacement/);
    unlinkSync(fixturePaths(fixture).spoolPath);
    renameSync(original, fixturePaths(fixture).spoolPath);
    h.replay(intent.id, { recipient: "recipient-a" });
    assert.equal(h.clean(), true);
  } finally { h?.close(); fixture.dispose(); }
});
