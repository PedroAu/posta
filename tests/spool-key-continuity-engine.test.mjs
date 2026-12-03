import test from "node:test";
import assert from "node:assert/strict";
import {
  createContinuityEngineFixture as fixture,
  applyContinuityPlanFixture as apply,
} from "./helpers/spool-key-continuity-engine-fixture.mjs";
import {
  planReserve,
  planConfirm,
  planRevoke,
  inspectContinuitySnapshot as inspect,
  classifyObservation as observe,
} from "../server/intake/spool-key-continuity-engine.mjs";
import {
  continuityDigest as H,
  canonicalContinuityBytes as C,
} from "../server/intake/spool-key-continuity-contract.mjs";
import { buildOperationalSpoolKeyReservation } from "../server/intake/operational-spool-key-reservation.mjs";
const clone = (value) => JSON.parse(C(value));
function boot(f) {
  const attempt = f.bootstrap();
  const pending = apply(
    f.snapshot,
    planReserve(f.snapshot, attempt.intent, attempt.authorization),
  );
  const evidence = f.evidence(attempt.intent);
  const current = apply(
    pending,
    planConfirm(
      pending,
      f.confirmationRequest(pending, attempt.intent, evidence),
      evidence,
    ),
  );
  return { attempt, pending, evidence, current };
}
function advance(f, current, index = 2, previous = null) {
  const attempt = f.advance(current, index, previous);
  const pending = apply(
    current,
    planReserve(current, attempt.intent, attempt.authorization),
  );
  const evidence = f.evidence(attempt.intent, attempt.source);
  return {
    attempt,
    pending,
    evidence,
    current: apply(
      pending,
      planConfirm(
        pending,
        f.confirmationRequest(pending, attempt.intent, evidence),
        evidence,
      ),
    ),
  };
}

test("genesis, bootstrap, advancement and rotation reconstruct every record without authority", () => {
  const f = fixture(),
    b = boot(f),
    a = advance(f, b.current),
    rotated = advance(f, a.current, 3, a.attempt);
  for (const snapshot of [
    f.snapshot,
    b.pending,
    b.current,
    a.pending,
    a.current,
    rotated.current,
  ]) {
    const result = inspect(snapshot);
    assert.equal(result.ledgerReconstructed, true);
    assert.deepEqual(Object.values(result.gates), Array(8).fill(false));
  }
  assert.equal(rotated.current.head.revision, "6");
  assert.equal(rotated.current.head.checkpoint.version, "2");
  assert.equal(rotated.current.head.activeKeys.length, 2);
  assert.equal(rotated.current.head.revokedKeys.length, 2);
  const observation = observe(
    rotated.current,
    f.observeRequest(a.attempt.intent.attemptId),
    rotated.attempt.source,
    rotated.evidence.witness,
  );
  assert.equal(observation.view, "CURRENT_MATCH");
  assert.equal(observation.attemptStatus, "CONFIRMED");
  assert.equal(observation.gates.admission, false);
});

test("plans are deterministic and compare the whole head before an atomic application", () => {
  const f = fixture(),
    a = f.bootstrap(),
    b = f.bootstrap(f.snapshot, 4);
  const first = planReserve(f.snapshot, a.intent, a.authorization),
    rival = planReserve(f.snapshot, b.intent, b.authorization);
  assert.deepEqual(first, planReserve(f.snapshot, a.intent, a.authorization));
  const pending = apply(f.snapshot, first);
  assert.throws(() => apply(pending, rival), /CAS conflict/);
  assert.equal(
    planReserve(pending, b.intent, b.authorization).classification,
    "CONFLICT",
  );
  const rebased = { ...b.intent, expectedHead: f.headRef(pending) };
  assert.equal(
    planReserve(pending, rebased, f.authorize(rebased)).classification,
    "BLOCKED",
  );
  assert.equal(pending.head.checkpoint.version, "0");
  assert.ok(Object.isFrozen(first.plan.insertRecords));
});

test("nonce and raw-material reuse collide permanently even with newly signed valid intent", () => {
  const f = fixture(),
    b = boot(f),
    a = advance(f, b.current);
  const revoke = f.revoke(a.current);
  revoke.intent.authorizationNonce = b.attempt.intent.authorizationNonce;
  revoke.evidence.authorizationEvidence = f.authorize(revoke.intent);
  assert.equal(
    planRevoke(a.current, revoke.intent, revoke.evidence).classification,
    "CONFLICT",
  );

  const next = f.advance(a.current, 3, a.attempt);
  next.options.materialFingerprints[0].materialSha256 =
    a.attempt.intent.newMaterials[0].materialSha256;
  const built = buildOperationalSpoolKeyReservation(next.options);
  next.intent.sourceOperationDigest = built.operationDigest;
  next.intent.targetCheckpoint = built.nextGlobalHead;
  next.intent.newMaterials[0].materialSha256 =
    a.attempt.intent.newMaterials[0].materialSha256;
  next.authorization.sourceArtifacts.reservationOptions.materialFingerprints =
    next.options.materialFingerprints;
  next.authorization = f.authorize(
    next.intent,
    next.authorization.sourceArtifacts,
  );
  assert.equal(
    planReserve(a.current, next.intent, next.authorization).classification,
    "CONFLICT",
  );
  assert.equal(inspect(a.current).ledgerReconstructed, true);
});

test("callbacks, accessors, proxies and forged successful declarations never enter a plan", () => {
  const f = fixture(),
    attempt = f.bootstrap();
  let called = false;
  const accessor = { ...f.snapshot };
  Object.defineProperty(accessor, "head", {
    get() {
      called = true;
      return f.snapshot.head;
    },
  });
  const proxy = new Proxy(f.snapshot, {
    ownKeys() {
      called = true;
      return [];
    },
  });
  for (const snapshot of [
    accessor,
    proxy,
    { ...f.snapshot, authorized: true },
    null,
  ]) {
    const result = planReserve(snapshot, attempt.intent, attempt.authorization);
    assert.equal(result.classification, "INVALID");
    assert.equal(result.plan, null);
    assert.deepEqual(Object.values(result.gates), Array(8).fill(false));
  }
  assert.equal(
    planReserve(f.snapshot, attempt.intent, {
      ...attempt.authorization,
      success: true,
    }).classification,
    "INVALID",
  );
  assert.equal(called, false);
});

test("expiry only allows exact historical replay; divergent attempt and new expired intent never write", () => {
  const f = fixture(),
    b = boot(f),
    now = Date.parse("2026-12-04T00:00:00.000Z");
  const expired = {
    ...b.attempt.authorization,
    validityInterval: { lowerMs: now, upperMs: now + 1 },
  };
  assert.equal(
    planReserve(b.current, b.attempt.intent, expired).classification,
    "EXACT_REPLAY",
  );
  const altered = { ...b.attempt.intent, authorizationNonce: "f".repeat(64) };
  assert.equal(
    planReserve(b.current, altered, f.authorize(altered)).classification,
    "CONFLICT",
  );
  const fresh = f.bootstrap(f.snapshot, 7),
    stale = {
      ...fresh.authorization,
      validityInterval: expired.validityInterval,
    };
  assert.equal(
    planReserve(f.snapshot, fresh.intent, stale).classification,
    "INVALID",
  );
  assert.equal(
    planConfirm(
      b.current,
      f.confirmationRequest(b.pending, b.attempt.intent, b.evidence),
      b.evidence,
    ).classification,
    "EXACT_REPLAY",
  );
});

test("every missing record and every orphan is rejected even with an intact current head", () => {
  const f = fixture(),
    b = boot(f),
    a = advance(f, b.current);
  for (const row of a.current.records) {
    const candidate = clone(a.current);
    candidate.records = candidate.records.filter(
      (item) => item.key !== row.key,
    );
    assert.equal(inspect(candidate).ledgerReconstructed, false, row.key);
  }
  const orphan = clone(a.current),
    auth = clone(orphan.records.find((row) => row.key.startsWith("AUTH#")));
  auth.value.authorizationNonce = "f".repeat(64);
  auth.key = `AUTH#${auth.value.authorizationNonce}`;
  orphan.records.push(auth);
  orphan.records.sort((a, b) => a.key.localeCompare(b.key));
  assert.equal(inspect(orphan).ledgerReconstructed, false);
  const duplicate = clone(a.current);
  duplicate.records.push(duplicate.records[0]);
  assert.equal(inspect(duplicate).ledgerReconstructed, false);
});

test("signature, nonce index, evidence and head forgeries cannot be hidden behind valid JSON", () => {
  const f = fixture(),
    b = boot(f),
    a = advance(f, b.current);
  for (const mutate of [
    (s) => {
      s.head.checkpoint.digest = "f".repeat(64);
    },
    (s) => {
      s.records.find((r) =>
        r.key.startsWith("INTENT#"),
      ).value.authorizationEvidence.signature =
        Buffer.alloc(64).toString("base64url");
    },
    (s) => {
      s.records.find((r) => r.key.startsWith("AUTH#")).value.ownerId =
        "00000000-0000-4000-8000-000000000099";
    },
    (s) => {
      s.records.find((r) =>
        r.key.startsWith("MATERIAL#"),
      ).value.material.epochId = "fake";
    },
    (s) => {
      s.records.find((r) =>
        r.key.startsWith("EVENT#"),
      ).value.targetStateSha256 = "f".repeat(64);
    },
    (s) => {
      s.publicKeys.administrativePublicKeySpki =
        s.publicKeys.witnessPublicKeySpki;
    },
    (s) => {
      s.anchor.witness.namespaceIncarnationId = "restored";
    },
  ]) {
    const bad = clone(a.current);
    mutate(bad);
    assert.equal(inspect(bad).ledgerReconstructed, false);
    assert.equal(
      observe(bad, f.observeRequest(null), null, null).view,
      "UNKNOWN",
    );
    assert.notEqual(
      planReserve(bad, a.attempt.intent, a.attempt.authorization)
        .classification,
      "PLAN",
    );
  }
});

test("pending revocation latches and confirms only to terminal with material consumption preserved", () => {
  const f = fixture(),
    b = boot(f),
    a = f.advance(b.current);
  const pending = apply(
    b.current,
    planReserve(b.current, a.intent, a.authorization),
  );
  const revoke = f.revoke(pending),
    latched = apply(
      pending,
      planRevoke(pending, revoke.intent, revoke.evidence),
    );
  assert.equal(latched.head.phase, "PENDING_ADVANCE");
  assert.equal(latched.head.pendingAttemptId, a.intent.attemptId);
  assert.equal(inspect(latched).ledgerReconstructed, true);
  const evidence = f.evidence(a.intent, a.source);
  const terminal = apply(
    latched,
    planConfirm(
      latched,
      f.confirmationRequest(latched, a.intent, evidence),
      evidence,
    ),
  );
  assert.equal(terminal.head.phase, "REVOKED");
  assert.equal(terminal.head.activeKeys.length, 0);
  assert.equal(terminal.head.revokedKeys.length, 2);
  assert.equal(inspect(terminal).ledgerReconstructed, true);
  for (const row of pending.records.filter((row) =>
    /^(AUTH|MATERIAL|KEY)#/.test(row.key),
  ))
    assert.ok(terminal.records.some((item) => C(item).equals(C(row))));
  assert.equal(
    planRevoke(terminal, revoke.intent, revoke.evidence).classification,
    "EXACT_REPLAY",
  );
  const next = f.advance(terminal, 4, a);
  assert.equal(
    planReserve(terminal, next.intent, next.authorization).classification,
    "BLOCKED",
  );
});

test("terminal revocation cannot be silently rebased or replaced, and old observations grant nothing", () => {
  const f = fixture(),
    b = boot(f),
    revoked = f.revoke(b.current, 50, "RETIRED");
  const stale = f.revoke(f.snapshot, 51);
  assert.equal(
    planRevoke(b.current, stale.intent, stale.evidence).classification,
    "CONFLICT",
  );
  const terminal = apply(
    b.current,
    planRevoke(b.current, revoked.intent, revoked.evidence),
  );
  assert.equal(inspect(terminal).ledgerReconstructed, true);
  assert.equal(
    observe(
      terminal,
      f.observeRequest(b.attempt.intent.attemptId),
      f.initialSource,
      b.evidence.witness,
    ).view,
    "TERMINAL",
  );
  const changed = { ...revoked.intent, target: "REVOKED" };
  assert.equal(
    planRevoke(terminal, changed, {
      ...revoked.evidence,
      authorizationEvidence: f.authorize(changed),
    }).classification,
    "CONFLICT",
  );
});

test("old or partial origins cannot confirm a pending attempt or report current matching state", () => {
  const f = fixture(),
    b = boot(f),
    a = advance(f, b.current);
  assert.equal(
    observe(
      a.current,
      f.observeRequest(a.attempt.intent.attemptId),
      f.initialSource,
      b.evidence.witness,
    ).view,
    "UNKNOWN",
  );
  assert.equal(
    observe(a.current, f.observeRequest(a.attempt.intent.attemptId), null, null)
      .attemptStatus,
    "CONFIRMED",
  );
  const missing = clone(a.attempt.source);
  missing.history.items = missing.history.items.slice(1);
  const forged = f.evidence(a.attempt.intent, missing);
  assert.equal(
    planConfirm(
      a.pending,
      f.confirmationRequest(a.pending, a.attempt.intent, forged),
      forged,
    ).classification,
    "INVALID",
  );
  const stale = f.evidence(a.attempt.intent, f.initialSource);
  assert.equal(
    planConfirm(
      a.pending,
      f.confirmationRequest(a.pending, a.attempt.intent, stale),
      stale,
    ).classification,
    "INVALID",
  );
});

test("a complete rollback of the independent input is explicitly outside a pure engine's detection", () => {
  const f = fixture(),
    old = boot(f),
    current = advance(f, old.current);
  assert.equal(
    observe(
      current.current,
      f.observeRequest(null),
      f.initialSource,
      old.evidence.witness,
    ).view,
    "UNKNOWN",
  );
  // With every input restored to an internally valid old snapshot, no external
  // current pin/read exists in this pure function. Never label this antirollback.
  const clonedOld = clone(old.current);
  assert.equal(inspect(clonedOld).ledgerReconstructed, true);
  const oldCoherence = observe(
    clonedOld,
    f.observeRequest(null),
    f.initialSource,
    old.evidence.witness,
  );
  assert.equal(oldCoherence.view, "CURRENT_MATCH");
  assert.equal(oldCoherence.gates.continuity, false);
  assert.equal(oldCoherence.gates.authorityCurrent, false);
  clonedOld.anchor.continuityIncarnationId = "replacement-incarnation";
  assert.equal(inspect(clonedOld).ledgerReconstructed, false);
});

test("recovery keeps original attempt/fence and validates distinct successor scope; signatures are mandatory", () => {
  const f = fixture(),
    b = boot(f),
    a = f.advance(b.current),
    pending = apply(
      b.current,
      planReserve(b.current, a.intent, a.authorization),
    );
  const fence = {
    ...a.intent.originFence,
    mode: "recovery",
    ownerInstanceId: "successor-owner",
    scopeId: "successor-scope",
    predecessorScopeId: a.intent.originFence.scopeId,
  };
  const evidence = f.evidence(a.intent, a.source, fence),
    request = f.confirmationRequest(pending, a.intent, evidence);
  const result = planConfirm(pending, request, evidence);
  assert.equal(result.classification, "PLAN");
  assert.equal(inspect(apply(pending, result)).ledgerReconstructed, true);
  for (const changed of [
    { ...fence, predecessorScopeId: "other" },
    { ...fence, ownerInstanceId: a.intent.originFence.ownerInstanceId },
    { ...fence, fenceDomainId: "other" },
  ]) {
    const invalid = f.evidence(a.intent, a.source, changed);
    assert.equal(
      planConfirm(
        pending,
        f.confirmationRequest(pending, a.intent, invalid),
        invalid,
      ).classification,
      "INVALID",
    );
  }
  const bad = clone(evidence);
  bad.audit.signature = Buffer.alloc(64).toString("base64url");
  assert.equal(
    planConfirm(pending, f.confirmationRequest(pending, a.intent, bad), bad)
      .classification,
    "INVALID",
  );
  assert.equal(pending.head.phase, "PENDING_ADVANCE");
});
