import test, { after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { fork } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  provisionSyntheticContinuityComposition as provision,
  openSyntheticContinuityComposition as open,
} from "./helpers/synthetic-continuity-ledger.mjs";
import { createContinuityEngineFixture as fixture } from "./helpers/spool-key-continuity-engine-fixture.mjs";
import {
  beginContinuityObservation as begin,
  finishContinuityObservation as finish,
} from "../server/intake/operational-spool-key-continuity.mjs";
import { buildOperationalSpoolKeyReservation } from "../server/intake/operational-spool-key-reservation.mjs";
import { continuityDigest as H } from "../server/intake/spool-key-continuity-contract.mjs";
const old = Object.fromEntries(
  ["NODE_ENV", "POSTA_TEST_SLICE", "AWS_LAMBDA_FUNCTION_NAME"].map((k) => [
    k,
    process.env[k],
  ]),
);
process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";
delete process.env.AWS_LAMBDA_FUNCTION_NAME;
after(() => {
  for (const [k, v] of Object.entries(old)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
const cleanups = new WeakMap();
function setup(t) {
  const parentDirectory = mkdtempSync(
      join(realpathSync(tmpdir()), "posta-continuity-pipeline-"),
    ),
    f = fixture(),
    closers = [];
  cleanups.set(t, closers);
  t.after(async () => {
    for (const close of closers) await close();
    rmSync(parentDirectory, { recursive: true, force: true });
  });
  const config = provision({
    parentDirectory,
    snapshot: f.snapshot,
    initialSource: f.initialSource,
    signingKeys: Object.fromEntries(
      ["auditor", "witness", "continuity"].map((role) => [
        role,
        f.keys[role].privateKey,
      ]),
    ),
    fenceDomainId: "pipeline-fence",
  });
  const reopen = (fault = null) => {
    const value = open({ ...config, fault });
    closers.push(() => value.close());
    return value;
  };
  return { f, config, reopen, parentDirectory };
}
function command(f, attempt, scope) {
  const now = Date.now();
  attempt.intent = {
    ...attempt.intent,
    originFence: scope,
    issuedAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 60000).toISOString(),
  };
  attempt.authorization = f.authorize(
    attempt.intent,
    attempt.authorization.sourceArtifacts,
  );
  return attempt;
}
async function bootstrap(f, api) {
  const b = command(f, f.bootstrap(), api.scope);
  assert.equal(
    (await api.execute(b.intent, b.authorization)).outcome,
    "COMMITTED",
  );
  return (await api.inspect()).snapshot;
}
function observe(f, api, attemptId, expectedHead = null) {
  const a = f.snapshot.anchor,
    pins = {
      anchorSha256: H("anchor", a),
      authorityDomainId: a.authorityDomainId,
      continuityIncarnationId: a.continuityIncarnationId,
      continuityKeySha256: a.trustKeys.continuityKeySha256,
    };
  const handle = begin({
    pins,
    publicKey: f.keys.continuity.publicKey,
    attemptId,
    expectedHead,
    timeoutMs: 5000,
  });
  return api.observe(handle.request).then((bytes) => {
    const now = Date.now();
    return {
      verified: finish(handle, bytes, { lowerMs: now, upperMs: now }),
      handle,
      bytes,
    };
  });
}
function effectCounts(config) {
  const source = new DatabaseSync(join(config.directory, "source.sqlite"), {
    readOnly: true,
  });
  const witness = new DatabaseSync(join(config.directory, "witness.sqlite"), {
    readOnly: true,
  });
  try {
    const history = JSON.parse(
      Buffer.from(
        source.prepare("SELECT bytes FROM synthetic_continuity_source").get()
          .bytes,
      ),
    );
    return {
      source: history.items.filter((row) => row.sk.S.startsWith("OP#")).length,
      witness: witness
        .prepare("SELECT count(*) AS n FROM spool_key_witness_commands")
        .get().n,
    };
  } finally {
    source.close();
    witness.close();
  }
}

function worker(t, config, fault, clockOffsetMs = 0) {
  const child = fork(
    new URL(
      "./helpers/synthetic-continuity-composition-process.mjs",
      import.meta.url,
    ),
    [config.directory, config.compositionSha256, fault ?? "none"],
    { stdio: ["ignore", "ignore", "pipe", "ipc"], env: { ...process.env, POSTA_CONTINUITY_SYNTHETIC_CLOCK_OFFSET_MS: String(clockOffsetMs) } },
  );
  let ended = false,
    waiting = null,
    stderr = "";
  const messages = [];
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-1000);
  });
  child.on("message", (value) => {
    if (waiting) {
      const send = waiting;
      waiting = null;
      send(value);
    } else messages.push(value);
  });
  const exited = new Promise((resolve) =>
    child.once("exit", (code, signal) => {
      ended = true;
      resolve({ code, signal });
    }),
  );
  const waitExit = () =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(Error("child exit timeout"));
      }, 10000);
      exited.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  cleanups.get(t).push(async () => {
    if (!ended) child.kill("SIGKILL");
    await waitExit();
  });
  const next = () =>
    messages.length
      ? Promise.resolve(messages.shift())
      : new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            waiting = null;
            reject(Error("child timeout " + stderr));
          }, 10000);
          waiting = (value) => {
            clearTimeout(timer);
            resolve(value);
          };
        });
  return {
    send: (value) => child.send(value),
    kill: (signal) => child.kill(signal),
    next,
    waitExit,
    async request(message) {
      child.send(message);
      const answer = await next();
      assert.equal(answer.phase, "result");
      return answer.result;
    },
  };
}

test("private pipeline reserves then updates source/DO and signs a fresh continuity observation under the lock", async (t) => {
  const { f, config, reopen } = setup(t),
    api = reopen(),
    current = await bootstrap(f, api);
  assert.deepEqual(Object.keys(api).sort(), [
    "close",
    "execute",
    "inspect",
    "observe",
    "reconcile",
    "revoke",
    "scope",
  ]);
  assert.equal(
    readdirSync(config.directory).some((name) =>
      name.includes("administrative"),
    ),
    false,
  );
  const a = command(f, f.advance(current), api.scope);
  assert.equal(
    (await api.execute(a.intent, a.authorization)).outcome,
    "COMMITTED",
  );
  const state = await api.inspect();
  assert.equal(state.snapshot.head.revision, "4");
  assert.deepEqual(state.sourceHead, state.snapshot.head.checkpoint);
  assert.deepEqual({ ...state.witnessHead }, state.sourceHead);
  const observed = await observe(f, api, a.intent.attemptId);
  assert.equal(observed.verified.payload.view, "CURRENT_MATCH");
  assert.equal(observed.verified.payload.attemptStatus, "CONFIRMED");
  assert.deepEqual(
    Object.values(observed.verified.gates),
    Array(8).fill(false),
  );
  const now = Date.now();
  assert.throws(() =>
    finish(observed.handle, observed.bytes, { lowerMs: now, upperMs: now }),
  );
  assert.equal(
    (await api.execute(a.intent, a.authorization)).classification,
    "EXACT_REPLAY",
  );
  assert.equal((await api.inspect()).snapshot.head.revision, "4");
});

for (const fault of [
  "after-reserve",
  "before-source",
  "before-source-commit",
  "after-source",
  "before-do",
  "before-do-commit",
  "after-do",
  "before-confirm",
  "after-confirm",
])
  test(`pipeline SIGKILL ${fault}: new process reconciles the same attempt without duplicate effects`, async (t) => {
    const { f, config, reopen } = setup(t),
      api = reopen(),
      current = await bootstrap(f, api);
    await api.close();
    const child = worker(t, config, fault),
      ready = await child.next(),
      a = command(f, f.advance(current), ready.scope);
    child.send({
      method: "execute",
      intent: a.intent,
      authorization: a.authorization,
    });
    assert.deepEqual(await child.waitExit(), { code: null, signal: "SIGKILL" });
    const cold = reopen(),
      before = await cold.inspect();
    assert.equal(
      before.snapshot.head.phase,
      fault === "after-confirm" ? "CURRENT" : "PENDING_ADVANCE",
    );
    const result = await cold.reconcile(a.intent.attemptId);
    assert.ok(["COMMITTED", "NOT_SUBMITTED"].includes(result.outcome));
    const end = await cold.inspect();
    assert.equal(end.snapshot.head.revision, "4");
    assert.equal(end.sourceHead.version, "1");
    assert.deepEqual({ ...end.witnessHead }, end.sourceHead);
    assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
    assert.equal(
      end.snapshot.records.filter(
        (row) => row.key === `RESULT#${a.intent.attemptId}`,
      ).length,
      1,
    );
    assert.equal(
      (await cold.reconcile(a.intent.attemptId)).classification,
      "EXACT_REPLAY",
    );
    assert.equal(
      (await observe(f, cold, a.intent.attemptId)).verified.payload.view,
      "CURRENT_MATCH",
    );
  });

test("two fresh recovery processes serialize one pending attempt after owner death; an old standby cannot adopt it", async (t) => {
  const { f, config, reopen } = setup(t),
    initial = reopen(),
    current = await bootstrap(f, initial);
  await initial.close();

  const standby = worker(t, config, null);
  assert.equal((await standby.next()).phase, "ready");
  assert.equal((await standby.request({ method: "inspect" })).snapshot.head.phase, "CURRENT");

  const owner = worker(t, config, "after-reserve"),
    original = await owner.next(),
    a = command(f, f.advance(current), original.scope);
  owner.send({ method: "execute", intent: a.intent, authorization: a.authorization });
  assert.deepEqual(await owner.waitExit(), { code: null, signal: "SIGKILL" });
  const refused = await standby.request({ method: "reconcile", attemptId: a.intent.attemptId });
  assert.equal(refused.outcome, "UNKNOWN", "a process that first saw CURRENT may not adopt a later owner's PENDING");
  assert.deepEqual(Object.values(refused.gates), Array(8).fill(false));
  assert.deepEqual(effectCounts(config), { source: 0, witness: 1 });

  const first = worker(t, config, "hold-after-source"),
    firstReady = await first.next();
  assert.equal(firstReady.phase, "ready");
  first.send({ method: "reconcile", attemptId: a.intent.attemptId });
  assert.equal((await first.next()).phase, "held-source");

  const second = worker(t, config, "signal-lock-contention"),
    secondReady = await second.next();
  assert.equal(secondReady.phase, "ready");
  assert.notEqual(secondReady.scope.ownerInstanceId, firstReady.scope.ownerInstanceId);
  second.send({ method: "reconcile", attemptId: a.intent.attemptId });
  assert.equal((await second.next()).phase, "lock-contended", "the second process attempted the same lock while the first held it");
  first.kill("SIGKILL");
  assert.deepEqual(await first.waitExit(), { code: null, signal: "SIGKILL" });

  const reply = await second.next();
  assert.equal(reply.phase, "result");
  const answer = reply.result;
  assert.equal(answer.outcome, "COMMITTED");
  assert.deepEqual(Object.values(answer.gates), Array(8).fill(false));
  const cold = reopen(),
    end = await cold.inspect(),
    result = end.snapshot.records.find((row) => row.key === `RESULT#${a.intent.attemptId}`)?.value;
  assert.equal(end.snapshot.head.revision, "4");
  assert.equal(end.snapshot.head.pendingAttemptId, null);
  assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
  assert.ok(result);
  assert.equal(result.evidence.executionFence.mode, "recovery");
  assert.equal(result.evidence.executionFence.predecessorScopeId, original.scope.scopeId);
  assert.equal(result.evidence.executionFence.ownerInstanceId, secondReady.scope.ownerInstanceId);
  assert.equal(result.evidence.executionFence.scopeId, secondReady.scope.scopeId);
  assert.equal((await cold.reconcile(a.intent.attemptId)).classification, "EXACT_REPLAY");
});

test("expired original command after owner crash recovers only its reserved attempt in a new process", async (t) => {
  const { f, config, reopen } = setup(t),
    initial = reopen(),
    current = await bootstrap(f, initial);
  await initial.close();
  const owner = worker(t, config, "after-reserve"),
    ready = await owner.next(),
    a = command(f, f.advance(current), ready.scope);
  owner.send({ method: "execute", intent: a.intent, authorization: a.authorization });
  assert.deepEqual(await owner.waitExit(), { code: null, signal: "SIGKILL" });
  assert.deepEqual(effectCounts(config), { source: 0, witness: 1 });

  const recovering = worker(t, config, null, 120000);
  assert.equal((await recovering.next()).phase, "ready");
  const reply = await recovering.request({ method: "reconcile", attemptId: a.intent.attemptId });
  assert.equal(reply.outcome, "COMMITTED");
  assert.deepEqual(Object.values(reply.gates), Array(8).fill(false));
  const cold = reopen(),
    end = await cold.inspect(),
    results = end.snapshot.records.filter((row) => row.key === `RESULT#${a.intent.attemptId}`);
  assert.equal(end.snapshot.head.phase, "CURRENT");
  assert.equal(end.snapshot.head.revision, "4");
  assert.equal(results.length, 1);
  assert.equal(results[0].value.evidence.executionFence.mode, "recovery");
  assert.equal(results[0].value.evidence.executionFence.predecessorScopeId, ready.scope.scopeId);
  assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
  assert.equal((await recovering.request({ method: "reconcile", attemptId: a.intent.attemptId })).classification, "EXACT_REPLAY");
  assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
});

for (const files of [
  ["source.sqlite"],
  ["witness.sqlite"],
  ["source.sqlite", "witness.sqlite"],
])
  test(`cold restore of ${files.join("+")} with current ledger yields UNKNOWN and cannot reserve`, async (t) => {
    const { f, config, reopen } = setup(t),
      api = reopen(),
      current = await bootstrap(f, api),
      backups = Object.fromEntries(
        files.map((name) => [name, readFileSync(join(config.directory, name))]),
      );
    const a = command(f, f.advance(current), api.scope);
    assert.equal(
      (await api.execute(a.intent, a.authorization)).outcome,
      "COMMITTED",
    );
    const prior = (await api.inspect()).snapshot;
    await api.close();
    for (const [name, bytes] of Object.entries(backups))
      writeFileSync(join(config.directory, name), bytes);
    const cold = reopen(),
      observation = await observe(f, cold, a.intent.attemptId);
    assert.equal(observation.verified.payload.view, "UNKNOWN");
    assert.equal(observation.verified.payload.attemptStatus, "CONFIRMED");
    const next = command(f, f.advance(prior, 3, a), cold.scope);
    assert.equal(
      (await cold.execute(next.intent, next.authorization)).outcome,
      "UNKNOWN",
    );
    const inspector = reopen();
    assert.equal((await inspector.inspect()).snapshot.head.revision, "4");
  });

test("joint rollback of ledger, source and witness needs a head pin retained outside the restored files", async (t) => {
  const { f, config, reopen } = setup(t),
    first = reopen(),
    initial = await bootstrap(f, first);
  await first.close();
  const names = ["ledger.sqlite", "source.sqlite", "witness.sqlite"],
    prior = Object.fromEntries(
      names.map((name) => [name, readFileSync(join(config.directory, name))]),
    ),
    advancing = reopen(),
    a = command(f, f.advance(initial), advancing.scope);
  assert.equal(
    (await advancing.execute(a.intent, a.authorization)).outcome,
    "COMMITTED",
  );
  const advanced = (await advancing.inspect()).snapshot,
    retainedHead = {
      revision: advanced.head.revision,
      digest: H("head", advanced.head),
    };
  await advancing.close();
  writeFileSync(join(config.directory, "ledger.sqlite"), prior["ledger.sqlite"]);
  const unpaired = reopen();
  assert.equal(
    (await observe(f, unpaired, null)).verified.payload.view,
    "UNKNOWN",
  );
  await unpaired.close();
  for (const name of ["source.sqlite", "witness.sqlite"])
    writeFileSync(join(config.directory, name), prior[name]);
  const cold = worker(t, config, null);
  assert.equal((await cold.next()).phase, "ready");
  const observer = {
    observe: (request) =>
      cold
        .request({ method: "observe", request })
        .then((raw) => Buffer.from(raw, "base64url")),
  };
  const withoutExternalPin = await observe(f, observer, null);
  assert.equal(withoutExternalPin.verified.payload.view, "CURRENT_MATCH");
  assert.equal(withoutExternalPin.verified.payload.head.revision, "2");
  assert.deepEqual(
    Object.values(withoutExternalPin.verified.gates),
    Array(8).fill(false),
  );
  await assert.rejects(observe(f, observer, null, retainedHead));
  assert.deepEqual(effectCounts(config), { source: 0, witness: 1 });
});

test("revocation in another process waits across source/DO await and cannot use a stale head or old observation", async (t) => {
  const { f, config, reopen } = setup(t),
    api = reopen(),
    current = await bootstrap(f, api),
    cached = await observe(f, api, null);
  await api.close();
  const child = worker(t, config, "hold-after-source"),
    ready = await child.next(),
    a = command(f, f.advance(current), ready.scope);
  child.send({
    method: "execute",
    intent: a.intent,
    authorization: a.authorization,
  });
  assert.equal((await child.next()).phase, "held-source");
  const revoker = reopen(),
    revocation = command(
      f,
      {
        ...f.revoke(current),
        authorization: f.authorize(f.revoke(current).intent),
      },
      revoker.scope,
    );
  let resolved = false;
  const response = revoker
    .revoke(revocation.intent, revocation.authorization)
    .then((value) => {
      resolved = true;
      return value;
    });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(resolved, false);
  child.send("release-composition-hold");
  assert.equal((await child.next()).result.outcome, "COMMITTED");
  assert.equal((await response).classification, "CONFLICT");
  const latest = (await revoker.inspect()).snapshot,
    r = command(
      f,
      {
        ...f.revoke(latest, 60),
        authorization: f.authorize(f.revoke(latest, 60).intent),
      },
      revoker.scope,
    );
  assert.equal(
    (await revoker.revoke(r.intent, r.authorization)).outcome,
    "COMMITTED",
  );
  assert.equal(
    (await observe(f, revoker, null)).verified.payload.view,
    "TERMINAL",
  );
  const terminal = (await revoker.inspect()).snapshot;
  const next = command(f, f.advance(terminal, 3, a), revoker.scope);
  assert.equal(
    (await revoker.execute(next.intent, next.authorization)).classification,
    "BLOCKED",
  );
  assert.equal(cached.verified.payload.view, "CURRENT_MATCH");
  assert.equal((await revoker.inspect()).snapshot.head.phase, "REVOKED");
});

test("runtime uses its own laboratory time, cannot accept client confirmation, and never provisions missing stores or signer", async (t) => {
  const { f, config, reopen } = setup(t),
    api = reopen();
  const expired = command(f, f.bootstrap(), api.scope);
  expired.intent = {
    ...expired.intent,
    issuedAt: "2020-01-01T00:00:00.000Z",
    expiresAt: "2020-01-01T00:00:01.000Z",
  };
  expired.authorization = f.authorize(expired.intent, null, {
    lowerMs: 1577836800000,
    upperMs: 1577836800001,
  });
  assert.equal(
    (await api.execute(expired.intent, expired.authorization)).classification,
    "INVALID",
  );
  assert.equal((await api.inspect()).snapshot.head.revision, "0");
  assert.equal(typeof api.confirm, "undefined");
  assert.equal((await api.execute(() => true, {})).outcome, "UNKNOWN");
  await api.close();
  for (const name of [
    "source.sqlite",
    "witness.sqlite",
    "synthetic-continuity.pk8",
  ]) {
    const path = join(config.directory, name),
      original = readFileSync(path);
    unlinkSync(path);
    assert.throws(() => reopen());
    assert.equal(readdirSync(config.directory).includes(name), false);
    writeFileSync(path, original, { flag: "wx", mode: 0o600 });
  }
  process.env.AWS_LAMBDA_FUNCTION_NAME = "";
  try {
    assert.throws(() => open({ ...config, fault: null }));
  } finally {
    delete process.env.AWS_LAMBDA_FUNCTION_NAME;
  }
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    assert.throws(() => open({ ...config, fault: null }));
  } finally {
    process.env.NODE_ENV = previous;
  }
});

test("close while source is committed retains exclusion and prevents DO until a new recovery composition", async (t) => {
  const { f, config, reopen } = setup(t),
    api = reopen(),
    current = await bootstrap(f, api);
  await api.close();
  const child = worker(t, config, "hold-after-source"),
    ready = await child.next(),
    a = command(f, f.advance(current), ready.scope);
  child.send({
    method: "execute",
    intent: a.intent,
    authorization: a.authorization,
  });
  assert.equal((await child.next()).phase, "held-source");
  child.send("close-now");
  const cold = reopen();
  let obtained = false;
  const observing = cold.inspect().then((value) => {
    obtained = true;
    return value;
  });
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(obtained, false);
  child.send("release-composition-hold");
  const messages = [await child.next(), await child.next()];
  assert.equal(
    messages.find((m) => m.phase === "result").result.outcome,
    "UNKNOWN",
  );
  assert.ok(messages.some((m) => m.phase === "closed"));
  const state = await observing;
  assert.equal(state.snapshot.head.phase, "PENDING_ADVANCE");
  assert.deepEqual(effectCounts(config), { source: 1, witness: 1 });
  assert.equal((await cold.reconcile(a.intent.attemptId)).outcome, "COMMITTED");
  assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
});

test("pending revocation after source crash reconciles directly to terminal without another origin effect", async (t) => {
  const { f, config, reopen } = setup(t),
    api = reopen(),
    current = await bootstrap(f, api);
  await api.close();
  const child = worker(t, config, "after-source"),
    ready = await child.next(),
    a = command(f, f.advance(current), ready.scope);
  child.send({
    method: "execute",
    intent: a.intent,
    authorization: a.authorization,
  });
  assert.deepEqual(await child.waitExit(), { code: null, signal: "SIGKILL" });
  const cold = reopen(),
    pending = (await cold.inspect()).snapshot;
  assert.equal(
    (await observe(f, cold, a.intent.attemptId)).verified.payload.view,
    "PENDING",
  );
  const r = command(
    f,
    {
      ...f.revoke(pending),
      authorization: f.authorize(f.revoke(pending).intent),
    },
    cold.scope,
  );
  assert.equal(
    (await cold.revoke(r.intent, r.authorization)).outcome,
    "COMMITTED",
  );
  assert.equal((await cold.inspect()).snapshot.head.phase, "PENDING_ADVANCE");
  assert.equal((await cold.reconcile(a.intent.attemptId)).outcome, "COMMITTED");
  const final = (await cold.inspect()).snapshot;
  assert.equal(final.head.phase, "REVOKED");
  assert.equal(final.head.revision, "5");
  assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
  assert.equal(
    (await observe(f, cold, a.intent.attemptId)).verified.payload.view,
    "TERMINAL",
  );
});

test("source transaction refuses reuse of an existing operationId in an otherwise intact origin", async (t) => {
  const { f, config, reopen } = setup(t),
    api = reopen(),
    initial = await bootstrap(f, api);
  const a = command(f, f.advance(initial), api.scope);
  assert.equal(
    (await api.execute(a.intent, a.authorization)).outcome,
    "COMMITTED",
  );
  const current = (await api.inspect()).snapshot,
    next = f.advance(current, 3, a);
  next.options.operationId = a.intent.sourceOperationId;
  const built = buildOperationalSpoolKeyReservation({
    ...next.options,
    administrativePublicKey: f.keys.administrative.publicKey,
  });
  next.authorization.sourceArtifacts.reservationOptions.operationId =
    a.intent.sourceOperationId;
  next.intent = {
    ...next.intent,
    sourceOperationId: a.intent.sourceOperationId,
    sourceOperationDigest: built.operationDigest,
    targetCheckpoint: built.nextGlobalHead,
  };
  const signed = command(f, next, api.scope);
  const originalSource = readFileSync(join(config.directory, "source.sqlite")),
    originalDo = readFileSync(join(config.directory, "witness.sqlite"));
  assert.equal(
    (await api.execute(signed.intent, signed.authorization)).outcome,
    "UNKNOWN",
  );
  assert.deepEqual(
    readFileSync(join(config.directory, "source.sqlite")),
    originalSource,
  );
  assert.deepEqual(
    readFileSync(join(config.directory, "witness.sqlite")),
    originalDo,
  );
  const cold = reopen(),
    state = await cold.inspect();
  assert.equal(state.snapshot.head.phase, "PENDING_ADVANCE");
  assert.equal(state.snapshot.head.pendingAttemptId, signed.intent.attemptId);
  assert.deepEqual(effectCounts(config), { source: 1, witness: 2 });
});
