import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { addSyntheticJob, disposeTokenFixture, indexFixtureProbe, makeTokenFixture, publishGeneration, removeSyntheticHistoricalRecipient, resolveToken, runSyntheticMalformedIpc, runSyntheticMissingIpc, runSyntheticRestartScenario, tokenFrame, tokenLookup } from "./helpers/synthetic-token-index.mjs";

const firstKey = Buffer.alloc(32, 1);
const secondKey = Buffer.alloc(32, 2);
const firstToken = Buffer.from(" Synthetic+token/One ");
const nextToken = Buffer.from("Synthetic+token/Two");

test("restart supervisor uses separate processes and preserves uncertainty across publication boundaries", async () => {
  for (const inject of [undefined, "before-write", "before-commit", "after-commit", "after-validation", "before-file-sync", "before-rename", "after-rename", "after-sync"]) {
    const result = await runSyntheticRestartScenario(inject);
    assert.notEqual(result.first.pid, result.second.pid);
    if (inject === undefined) {
      assert.equal(result.first.status, "confirmed");
      assert.equal(result.second.status, "matched");
    } else if (["after-rename", "after-sync"].includes(inject)) {
      assert.equal(result.first.status, "uncertain");
      assert.equal(result.second.status, "matched");
    } else {
      assert.equal(result.first.status, "rejected");
      assert.equal(result.second.status, "unavailable");
    }
  }
});

test("restart rejects altered capability identities, installation, key and generation", async () => {
  for (const fault of ["directory-identity", "file-identity", "installation", "wrong-key", "wrong-key-id", "wrong-generation", "hardlink", "symlink", "missing"]) {
    const result = await runSyntheticRestartScenario(undefined, fault);
    assert.equal(result.first.status, "confirmed");
    assert.notEqual(result.first.pid, result.second.pid);
    assert.ok(["invalid-capability", "unavailable"].includes(result.second.status), fault);
  }
});

test("malformed IPC is rejected and previous generation survives pre-rename failures across restart", async () => {
  assert.equal((await runSyntheticMalformedIpc()).status, "invalid-capability");
  assert.notEqual(await runSyntheticMissingIpc(), 0);
  for (const inject of ["before-write", "before-commit", "after-commit", "after-validation", "before-file-sync", "before-rename"]) {
    const result = await runSyntheticRestartScenario(inject, undefined, true);
    assert.equal(result.first.status, "rejected");
    assert.equal(result.second.status, "matched");
  }
});
function setup() {
  const fixture = makeTokenFixture("installation-fixture");
  addSyntheticJob(fixture, { job: "job-a", tenant: "tenant-a", contact: "contact-a", recipient: "recipient-a" });
  addSyntheticJob(fixture, { job: "job-b", tenant: "tenant-b", contact: "contact-b", recipient: "recipient-b" });
  return fixture;
}
function options(overrides = {}) { return { generation: "gen-a", keyId: "key-a", key: firstKey, cutId: "cut-a", tokens: new Map([["job-a", firstToken], ["job-b", nextToken]]), expectedCount: 2, ...overrides }; }

test("u32 big-endian HMAC frame preserves exact token bytes and avoids concatenation ambiguity", () => {
  const hex = "00000015706f7374612f746f6b656e2d6c6f6f6b75702f76310000000169000000022058";
  assert.equal(tokenFrame("i", Buffer.from(" X")).toString("hex"), hex);
  const expected = createHmac("sha256", firstKey).update(Buffer.from(hex, "hex")).digest("hex");
  assert.equal(tokenLookup(firstKey, "i", Buffer.from(" X")), expected);
  assert.notEqual(tokenLookup(firstKey, "i", Buffer.from(" X")), tokenLookup(firstKey, "i", Buffer.from("x")));
  assert.notDeepEqual(tokenFrame("ab", Buffer.from("c")), tokenFrame("a", Buffer.from("bc")));
  assert.throws(() => tokenLookup(Buffer.alloc(4), "i", firstToken));
});

test("generation publishes, reopens, isolates installations and never persists key or token bytes", () => {
  const a = setup(); const b = makeTokenFixture("different-installation");
  try {
    assert.deepEqual(publishGeneration(a, options()), { status: "confirmed", generation: "gen-a", count: 2 });
    assert.deepEqual(resolveToken(a, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }), { generation: "gen-a", tenant: "tenant-a", job: "job-a", contact: "contact-a", recipient: "recipient-a", mode: "real" });
    assert.equal(resolveToken(a, { key: firstKey, keyId: "key-a", generation: "gen-a", token: Buffer.from("missing") }), null);
    assert.equal(indexFixtureProbe(a, "mode"), 0o600);
    const bytes = indexFixtureProbe(a, "bytes");
    assert.equal(bytes.includes(firstToken), false);
    assert.equal(bytes.includes(firstKey), false);
    assert.throws(() => resolveToken(b, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }));
    assert.throws(() => resolveToken({}, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }));
  } finally { disposeTokenFixture(a); disposeTokenFixture(b); }
});

test("rotation rejects old key and mismatched key id instead of reporting an empty index", () => {
  const f = setup();
  try {
    publishGeneration(f, options());
    publishGeneration(f, options({ generation: "gen-b", keyId: "key-b", key: secondKey }));
    assert.equal(resolveToken(f, { key: secondKey, keyId: "key-b", generation: "gen-b", token: firstToken }).generation, "gen-b");
    assert.throws(() => resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }), /identity/);
    assert.throws(() => resolveToken(f, { key: firstKey, keyId: "key-b", generation: "gen-b", token: firstToken }), /identity/);
    assert.throws(() => resolveToken(f, { key: undefined, keyId: "key-b", generation: "gen-b", token: firstToken }));
    assert.throws(() => resolveToken(f, { key: secondKey, keyId: "key-b", generation: "gen-a", token: firstToken }), /identity/);
    assert.throws(() => resolveToken(f, { key: secondKey, keyId: "key-b", token: firstToken }));
  } finally { disposeTokenFixture(f); }
});

test("source identity mismatches and missing historical references preserve the previous generation", () => {
  for (const missingRecipient of [false, true]) {
    const f = setup();
    try {
      publishGeneration(f, options());
      addSyntheticJob(f, { job: "job-c", tenant: missingRecipient ? "tenant-a" : "tenant-other", contact: "contact-a", recipient: "recipient-a" });
      if (missingRecipient) removeSyntheticHistoricalRecipient(f, "job-c");
      assert.throws(() => publishGeneration(f, options({ generation: "bad", expectedCount: 3, tokens: new Map([["job-a", firstToken], ["job-b", nextToken], ["job-c", Buffer.from("fixture-c")]]) })), /unresolvable/);
      assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }).job, "job-a");
    } finally { disposeTokenFixture(f); }
  }
});

test("only eligible real jobs enter the index; wrong source counts preserve the previous generation", () => {
  const f = setup();
  const simulatedToken = Buffer.from("fixture-simulated");
  try {
    publishGeneration(f, options());
    addSyntheticJob(f, { job: "job-simulated", tenant: "tenant-a", contact: "contact-a", recipient: "simulated-recipient", mode: "simulated" });
    addSyntheticJob(f, { job: "job-ineligible", tenant: "tenant-a", contact: "contact-a", recipient: "ineligible-recipient", eligible: false });
    assert.throws(() => addSyntheticJob(f, { job: "unknown", tenant: "tenant-a", contact: "contact-a", recipient: "x", mode: "unknown" }));
    assert.throws(() => publishGeneration(f, options({ generation: "bad", expectedCount: 3 })), /count/);
    assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }).job, "job-a");
    assert.deepEqual(publishGeneration(f, options({ generation: "gen-b", tokens: new Map([["job-a", firstToken], ["job-b", nextToken], ["job-simulated", simulatedToken]]) })), { status: "confirmed", generation: "gen-b", count: 2 });
    assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-b", token: simulatedToken }), null);
  } finally { disposeTokenFixture(f); }
});

test("same contact resolves each job's historical recipient independently", () => {
  const f = makeTokenFixture("installation-fixture");
  try {
    addSyntheticJob(f, { job: "old-job", tenant: "tenant-a", contact: "contact-a", recipient: "historical-old" });
    addSyntheticJob(f, { job: "new-job", tenant: "tenant-a", contact: "contact-a", recipient: "historical-new" });
    publishGeneration(f, options({ tokens: new Map([["old-job", firstToken], ["new-job", nextToken]]) }));
    assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }).recipient, "historical-old");
    assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: nextToken }).recipient, "historical-new");
  } finally { disposeTokenFixture(f); }
});

test("identical republish is deterministic and physical corruption fails closed", () => {
  const f = setup();
  try {
    publishGeneration(f, options());
    const previous = indexFixtureProbe(f, "bytes");
    publishGeneration(f, options());
    assert.deepEqual(indexFixtureProbe(f, "bytes"), previous);
    indexFixtureProbe(f, "corrupt-physical");
    assert.throws(() => resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }));
  } finally { disposeTokenFixture(f); }
});

test("conflicts, missing token and count mismatch reject publication and preserve previous generation", () => {
  const f = setup();
  try {
    publishGeneration(f, options());
    assert.throws(() => publishGeneration(f, options({ generation: "bad", tokens: new Map([["job-a", firstToken], ["job-b", firstToken]]) })), /ambiguous/);
    assert.throws(() => publishGeneration(f, options({ generation: "bad", lookup: () => "a".repeat(64) })), /ambiguous/);
    assert.throws(() => publishGeneration(f, options({ tokens: new Map([["job-a", firstToken]]) })), /unresolvable/);
    assert.throws(() => publishGeneration(f, options({ expectedCount: 3 })), /count/);
    assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }).generation, "gen-a");
  } finally { disposeTokenFixture(f); }
});

test("pre-rename failures preserve old generation; after-rename is explicitly uncertain", () => {
  const f = setup();
  try {
    publishGeneration(f, options());
    for (const inject of ["before-write", "before-commit", "after-commit", "after-validation", "before-file-sync", "before-rename"]) {
      assert.throws(() => publishGeneration(f, options({ generation: "gen-b", keyId: "key-b", key: secondKey, inject })), /injected/);
      assert.equal(resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }).generation, "gen-a");
    }
    assert.deepEqual(publishGeneration(f, options({ generation: "gen-b", keyId: "key-b", key: secondKey, inject: "after-rename" })), { status: "uncertain" });
    assert.equal(resolveToken(f, { key: secondKey, keyId: "key-b", generation: "gen-b", token: firstToken }).generation, "gen-b");
    assert.equal(publishGeneration(f, options({ generation: "gen-b", keyId: "key-b", key: secondKey })).status, "confirmed");
  } finally { disposeTokenFixture(f); }
});

test("corruption fails closed and helpers emit no logs of sensitive fixture data", () => {
  const f = setup(); const oldLog = console.log; const messages = [];
  try {
    console.log = (...args) => messages.push(args.join(" "));
    publishGeneration(f, options()); indexFixtureProbe(f, "corrupt");
    assert.throws(() => resolveToken(f, { key: firstKey, keyId: "key-a", generation: "gen-a", token: firstToken }), /digest/);
    assert.equal(messages.join(" ").includes(firstToken.toString()), false);
    assert.equal(messages.join(" ").includes("recipient-a"), false);
    assert.equal(messages.join(" ").includes(firstKey.toString("hex")), false);
  } finally { console.log = oldLog; disposeTokenFixture(f); }
});
