import test, { after } from "node:test";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  unlinkSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  provisionSyntheticContinuityLedger as provision,
  openSyntheticContinuityLedger as open,
} from "./helpers/synthetic-continuity-ledger.mjs";
import { createContinuityEngineFixture as fixture } from "./helpers/spool-key-continuity-engine-fixture.mjs";
import { canonicalContinuityBytes as C } from "../server/intake/spool-key-continuity-contract.mjs";
const original = {
  NODE_ENV: process.env.NODE_ENV,
  POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
  AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
};
process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";
delete process.env.AWS_LAMBDA_FUNCTION_NAME;
after(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
const childCleanups = new WeakMap();
function setup(t) {
  const parentDirectory = mkdtempSync(
    join(realpathSync(tmpdir()), "posta-continuity-durable-"),
  );
  childCleanups.set(t, []);
  let ledger;
  t.after(async () => {
    // Node runs these hooks in registration order: reap children explicitly
    // before removing the files, even when the body failed mid-operation.
    for (const stop of childCleanups.get(t)) await stop();
    await ledger?.close();
    rmSync(parentDirectory, { recursive: true, force: true });
  });
  const f = fixture(),
    config = provision({
      parentDirectory,
      snapshot: f.snapshot,
      fenceDomainId: "fixture-fence",
    });
  ledger = open({ ...config, fault: null });
  return { f, config, ledger, parentDirectory };
}
function authorize(f, attempt, scope) {
  attempt.intent = { ...attempt.intent, originFence: scope };
  attempt.authorization = f.authorize(
    attempt.intent,
    attempt.authorization.sourceArtifacts,
  );
  return attempt;
}
async function boot(f, ledger) {
  const b = authorize(f, f.bootstrap(), ledger.scope);
  assert.equal(
    (await ledger.reserve(b.intent, b.authorization)).outcome,
    "COMMITTED",
  );
  const p = await ledger.inspect(),
    evidence = f.evidence(b.intent, f.initialSource, p.recoveryFence);
  assert.equal(
    (
      await ledger.confirm(
        f.confirmationRequest(p.snapshot, b.intent, evidence),
        evidence,
      )
    ).outcome,
    "COMMITTED",
  );
  return { b, current: (await ledger.inspect()).snapshot };
}
function child(t, config, fault = null) {
  const process = fork(
    new URL("./helpers/synthetic-continuity-process.mjs", import.meta.url),
    [config.directory, config.configurationSha256, fault ?? "none"],
    {
      stdio: ["ignore", "ignore", "pipe", "ipc"],
      env: {
        ...globalThis.process.env,
        NODE_ENV: "test",
        POSTA_TEST_SLICE: "1",
      },
    },
  );
  const queue = [];
  let waiter = null,
    stderr = "";
  process.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  process.on("message", (message) => {
    if (waiter) {
      const w = waiter;
      waiter = null;
      w.resolve(message);
    } else queue.push(message);
  });
  let exited = false;
  const exit = new Promise((resolve) =>
    process.once("exit", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    }),
  );
  function next() {
    if (queue.length) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null;
        reject(Error(`child message timeout: ${stderr.slice(-300)}`));
      }, 8000);
      waiter = {
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      };
    });
  }
  function waitExit() {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!exited) process.kill("SIGKILL");
        reject(new Error("fixture process exit timeout"));
      }, 8000);
      exit.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }
  async function stop() {
    if (!exited) process.kill("SIGKILL");
    await waitExit();
  }
  childCleanups.get(t).push(stop);
  t.after(stop);
  return {
    process,
    next,
    get exit() {
      return waitExit();
    },
    send: (message) => process.send(message),
    async request(method, command, evidence) {
      process.send({ method, command, evidence });
      const response = await next();
      assert.equal(response.phase, "result");
      return response.result;
    },
  };
}

test("durable ledger preserves canonical history across close/reopen and binds plans to actual owner", async (t) => {
  const { f, config, ledger } = setup(t);
  assert.deepEqual(Object.keys(ledger).sort(), [
    "close",
    "confirm",
    "inspect",
    "reserve",
    "revoke",
    "scope",
  ]);
  const { current } = await boot(f, ledger);
  await ledger.close();
  const reopened = open({ ...config, fault: null });
  t.after(() => reopened.close());
  const observed = await reopened.inspect();
  assert.deepEqual(observed.snapshot, current);
  assert.notEqual(reopened.scope.ownerInstanceId, ledger.scope.ownerInstanceId);
  assert.deepEqual(Object.values(observed.gates), Array(8).fill(false));
  const a = f.advance(current);
  // A cryptographically valid command for a fabricated scope cannot mutate.
  assert.equal(
    (await reopened.reserve(a.intent, a.authorization)).outcome,
    "UNKNOWN",
  );
  const cold = open({ ...config, fault: null });
  t.after(() => cold.close());
  assert.equal((await cold.inspect()).snapshot.head.revision, "2");
});

test("two processes over the same HeadRef commit one reservation and reject the stale contender", async (t) => {
  const { f, config, ledger } = setup(t);
  await ledger.close();
  const a = child(t, config),
    b = child(t, config);
  const [ra, rb] = await Promise.all([a.next(), b.next()]);
  const aa = authorize(f, f.bootstrap(f.snapshot, 1), ra.scope),
    bb = authorize(f, f.bootstrap(f.snapshot, 2), rb.scope);
  const results = await Promise.all([
    a.request("reserve", aa.intent, aa.authorization),
    b.request("reserve", bb.intent, bb.authorization),
  ]);
  assert.equal(results.filter((r) => r.outcome === "COMMITTED").length, 1);
  assert.equal(
    results.filter((r) => r.classification === "CONFLICT").length,
    1,
  );
  const check = open({ ...config, fault: null });
  t.after(() => check.close());
  const s = (await check.inspect()).snapshot;
  assert.equal(s.head.revision, "1");
  assert.equal(
    s.records.filter((row) => row.key.startsWith("INTENT#")).length,
    1,
  );
  assert.equal(
    s.records.filter((row) => row.key.startsWith("AUTH#")).length,
    1,
  );
});

for (const fault of ["after-first-insert", "before-commit", "after-commit"])
  test(`SIGKILL at ${fault} preserves atomic reserve and reconciliation uses the original attempt`, async (t) => {
    const { f, config, ledger } = setup(t);
    await ledger.close();
    const crashed = child(t, config, fault),
      ready = await crashed.next();
    const attempt = authorize(f, f.bootstrap(), ready.scope);
    crashed.send({
      method: "reserve",
      command: attempt.intent,
      evidence: attempt.authorization,
    });
    assert.deepEqual(await crashed.exit, { code: null, signal: "SIGKILL" });
    const recovering = open({ ...config, fault: null });
    t.after(() => recovering.close());
    const observed = await recovering.inspect();
    if (fault !== "after-commit") {
      assert.equal(observed.snapshot.head.revision, "0");
      assert.equal(observed.snapshot.records.length, 0);
      // No rebase or silent adoption of the dead owner's new reservation.
      assert.equal(
        (await recovering.reserve(attempt.intent, attempt.authorization))
          .outcome,
        "UNKNOWN",
      );
    } else {
      assert.equal(observed.snapshot.head.phase, "PENDING_BOOTSTRAP");
      assert.equal(
        observed.snapshot.head.pendingAttemptId,
        attempt.intent.attemptId,
      );
      assert.equal(observed.recoveryFence.mode, "recovery");
      assert.equal(
        observed.recoveryFence.predecessorScopeId,
        ready.scope.scopeId,
      );
      const expired = {
        ...attempt.authorization,
        validityInterval: {
          lowerMs: Date.parse(attempt.intent.expiresAt) + 600000,
          upperMs: Date.parse(attempt.intent.expiresAt) + 600001,
        },
      };
      assert.equal(
        (await recovering.reserve(attempt.intent, expired)).classification,
        "EXACT_REPLAY",
      );
      const evidence = f.evidence(
        attempt.intent,
        f.initialSource,
        observed.recoveryFence,
      );
      const request = f.confirmationRequest(
        observed.snapshot,
        attempt.intent,
        evidence,
      );
      assert.equal(
        (await recovering.confirm(request, evidence)).outcome,
        "COMMITTED",
      );
      assert.equal(
        (await recovering.confirm(request, evidence)).classification,
        "EXACT_REPLAY",
      );
      const final = (await recovering.inspect()).snapshot;
      assert.equal(final.head.revision, "2");
      assert.equal(
        final.records.filter((r) => r.key.startsWith("RESULT#")).length,
        1,
      );
      assert.deepEqual(
        final.records.find((r) => r.key.startsWith("INTENT#")).value.intent,
        attempt.intent,
      );
    }
  });

test("lost response seals the instance; cold replay observes the one durable reservation", async (t) => {
  const { f, config, ledger } = setup(t);
  await ledger.close();
  const uncertain = open({ ...config, fault: "response-lost" });
  t.after(() => uncertain.close());
  const b = authorize(f, f.bootstrap(), uncertain.scope);
  assert.equal(
    (await uncertain.reserve(b.intent, b.authorization)).outcome,
    "UNKNOWN",
  );
  await assert.rejects(uncertain.inspect());
  const cold = open({ ...config, fault: null });
  t.after(() => cold.close());
  assert.equal(
    (await cold.reserve(b.intent, b.authorization)).classification,
    "EXACT_REPLAY",
  );
  assert.equal((await cold.inspect()).snapshot.head.revision, "1");
});

test("a competing process waits for the real flock; stale revocation is not silently rebased", async (t) => {
  const { f, config, ledger } = setup(t);
  const { current } = await boot(f, ledger);
  await ledger.close();
  const a = child(t, config, "hold-after-lock"),
    b = child(t, config);
  const ra = await a.next(),
    rb = await b.next();
  const advance = authorize(f, f.advance(current), ra.scope);
  const revoke = f.revoke(current);
  revoke.intent = { ...revoke.intent, originFence: rb.scope };
  revoke.evidence = {
    authorizationEvidence: f.authorize(revoke.intent),
    executionFence: rb.scope,
  };
  a.send({
    method: "reserve",
    command: advance.intent,
    evidence: advance.authorization,
  });
  assert.equal((await a.next()).phase, "held");
  let resolved = false;
  const revoking = b
    .request("revoke", revoke.intent, revoke.evidence)
    .then((value) => {
      resolved = true;
      return value;
    });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(resolved, false);
  a.send("release-continuity-hold");
  assert.equal((await a.next()).result.outcome, "COMMITTED");
  const result = await revoking;
  assert.equal(result.classification, "CONFLICT");
  const state = await b.request("inspect");
  assert.equal(state.snapshot.head.phase, "PENDING_ADVANCE");
  assert.equal(state.snapshot.head.terminalDirective, null);
});

test("pending revoke commits a durable latch; recovery confirms directly terminal once", async (t) => {
  const { f, config, ledger } = setup(t),
    { current } = await boot(f, ledger);
  const a = authorize(f, f.advance(current), ledger.scope);
  assert.equal(
    (await ledger.reserve(a.intent, a.authorization)).outcome,
    "COMMITTED",
  );
  await ledger.close();
  const recovering = open({ ...config, fault: null });
  t.after(() => recovering.close());
  let state = await recovering.inspect();
  const revoke = f.revoke(state.snapshot);
  revoke.intent = { ...revoke.intent, originFence: recovering.scope };
  revoke.evidence = {
    authorizationEvidence: f.authorize(revoke.intent),
    executionFence: recovering.scope,
  };
  assert.equal(
    (await recovering.revoke(revoke.intent, revoke.evidence)).outcome,
    "COMMITTED",
  );
  state = await recovering.inspect();
  assert.equal(state.snapshot.head.phase, "PENDING_ADVANCE");
  assert.equal(state.snapshot.head.terminalDirective.target, "REVOKED");
  const evidence = f.evidence(a.intent, a.source, state.recoveryFence),
    request = f.confirmationRequest(state.snapshot, a.intent, evidence);
  assert.equal(
    (await recovering.confirm(request, evidence)).outcome,
    "COMMITTED",
  );
  const final = (await recovering.inspect()).snapshot;
  assert.equal(final.head.phase, "REVOKED");
  assert.equal(final.head.activeKeys.length, 0);
  assert.equal(final.head.revokedKeys.length, 2);
  assert.equal(
    (await recovering.confirm(request, evidence)).classification,
    "EXACT_REPLAY",
  );
  assert.equal((await recovering.inspect()).snapshot.head.revision, "5");
});

test("missing, partial, noncanonical and foreign-root storage never provisions on reopen", async (t) => {
  const { f, config, ledger, parentDirectory } = setup(t);
  await ledger.close();
  const path = join(config.directory, "ledger.sqlite");
  const original = readFileSync(path);
  const db = new DatabaseSync(path);
  db.prepare("UPDATE continuity_records SET value=? WHERE key='HEAD'").run(
    Buffer.concat([C(f.snapshot.head), Buffer.from(" ")]),
  );
  db.close();
  const bad = open({ ...config, fault: null });
  t.after(() => bad.close());
  await assert.rejects(bad.inspect());
  writeFileSync(path, original);
  const snapshot = fixture().snapshot;
  const foreign = provision({
    parentDirectory,
    snapshot,
    fenceDomainId: "fixture-fence",
  });
  copyFileSync(join(foreign.directory, "ledger.sqlite"), path);
  const wrong = open({ ...config, fault: null });
  t.after(() => wrong.close());
  await assert.rejects(wrong.inspect());
  writeFileSync(path, Buffer.from("partial"));
  const partial = open({ ...config, fault: null });
  t.after(() => partial.close());
  await assert.rejects(partial.inspect());
  unlinkSync(path);
  assert.throws(() => open({ ...config, fault: null }));
});

test("factories reject production, Lambda even empty, unsafe paths and caller callbacks", async (t) => {
  const { config, ledger } = setup(t);
  await ledger.close();
  for (const [key, value] of [
    ["NODE_ENV", "production"],
    ["POSTA_TEST_SLICE", "0"],
    ["AWS_LAMBDA_FUNCTION_NAME", ""],
  ]) {
    const prior = process.env[key];
    process.env[key] = value;
    try {
      assert.throws(() => open({ ...config, fault: null }));
    } finally {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
    }
  }
  assert.throws(() => open({ ...config, fault: null, db: {} }));
  let called = false;
  const hostile = { ...config, fault: null };
  Object.defineProperty(hostile, "directory", {
    get() {
      called = true;
      return config.directory;
    },
  });
  assert.throws(() => open(hostile));
  assert.equal(called, false);
  const cold = open({ ...config, fault: null });
  t.after(() => cold.close());
  assert.equal((await cold.reserve(() => true, {})).outcome, "UNKNOWN");
  await assert.rejects(cold.inspect());
});

for (const fault of ["before-commit", "after-commit"])
  test(`confirmation ${fault} crash retains one RESULT and original evidence on replay`, async (t) => {
    const { f, config, ledger } = setup(t);
    const attempt = authorize(f, f.bootstrap(), ledger.scope);
    assert.equal(
      (await ledger.reserve(attempt.intent, attempt.authorization)).outcome,
      "COMMITTED",
    );
    await ledger.close();
    const crashed = child(t, config, fault);
    await crashed.next();
    const pending = await crashed.request("inspect");
    const evidence = f.evidence(
      attempt.intent,
      f.initialSource,
      pending.recoveryFence,
    );
    const request = f.confirmationRequest(
      pending.snapshot,
      attempt.intent,
      evidence,
    );
    crashed.send({ method: "confirm", command: request, evidence });
    assert.deepEqual(await crashed.exit, { code: null, signal: "SIGKILL" });
    const cold = open({ ...config, fault: null });
    t.after(() => cold.close());
    const state = await cold.inspect();
    if (fault === "before-commit") {
      assert.equal(state.snapshot.head.phase, "PENDING_BOOTSTRAP");
      assert.equal(
        state.snapshot.records.some((r) => r.key.startsWith("RESULT#")),
        false,
      );
      const renewed = f.evidence(
        attempt.intent,
        f.initialSource,
        state.recoveryFence,
      );
      assert.equal(
        (
          await cold.confirm(
            f.confirmationRequest(state.snapshot, attempt.intent, renewed),
            renewed,
          )
        ).outcome,
        "COMMITTED",
      );
    } else {
      assert.equal(state.snapshot.head.phase, "CURRENT");
      assert.equal(
        (await cold.confirm(request, evidence)).classification,
        "EXACT_REPLAY",
      );
      assert.deepEqual(
        C(
          state.snapshot.records.find((r) => r.key.startsWith("RESULT#")).value
            .evidence,
        ),
        C(evidence),
      );
    }
    const final = (await cold.inspect()).snapshot;
    assert.equal(final.head.revision, "2");
    assert.equal(
      final.records.filter((r) => r.key.startsWith("RESULT#")).length,
      1,
    );
  });

test("a live observer cannot adopt a foreign attempt created after its original locked claim", async (t) => {
  const { f, config, ledger } = setup(t);
  await ledger.inspect();
  const owner = open({ ...config, fault: null });
  t.after(() => owner.close());
  const b = authorize(f, f.bootstrap(), owner.scope);
  assert.equal(
    (await owner.reserve(b.intent, b.authorization)).outcome,
    "COMMITTED",
  );
  const state = await ledger.inspect();
  assert.equal(state.recoveryFence, null);
  const forged = {
    ...ledger.scope,
    mode: "recovery",
    predecessorScopeId: owner.scope.scopeId,
  };
  const evidence = f.evidence(b.intent, f.initialSource, forged);
  assert.equal(
    (
      await ledger.confirm(
        f.confirmationRequest(state.snapshot, b.intent, evidence),
        evidence,
      )
    ).outcome,
    "UNKNOWN",
  );
  assert.equal((await owner.inspect()).snapshot.head.revision, "1");
});

test("observed lock replacement during await seals the owner before any insert", async (t) => {
  const { f, config, ledger } = setup(t);
  await ledger.close();
  const a = child(t, config, "hold-after-lock"),
    ready = await a.next();
  const b = authorize(f, f.bootstrap(), ready.scope);
  a.send({ method: "reserve", command: b.intent, evidence: b.authorization });
  assert.equal((await a.next()).phase, "held");
  const lockPath = join(config.directory, "posta-maintenance.lock"),
    old = join(config.directory, "old.lock");
  renameSync(lockPath, old);
  writeFileSync(lockPath, "", { flag: "wx", mode: 0o600 });
  a.send("release-continuity-hold");
  assert.equal((await a.next()).result.outcome, "UNKNOWN");
  const cold = open({ ...config, fault: null });
  t.after(() => cold.close());
  const state = (await cold.inspect()).snapshot;
  assert.equal(state.head.revision, "0");
  assert.equal(state.records.length, 0);
});

test("a crash after advance reservation preserves all consumed material indexes before source effects", async (t) => {
  const { f, config, ledger } = setup(t),
    { current } = await boot(f, ledger);
  await ledger.close();
  const a = child(t, config, "after-commit"),
    ready = await a.next();
  const attempt = authorize(f, f.advance(current), ready.scope);
  a.send({
    method: "reserve",
    command: attempt.intent,
    evidence: attempt.authorization,
  });
  assert.deepEqual(await a.exit, { code: null, signal: "SIGKILL" });
  const cold = open({ ...config, fault: null });
  t.after(() => cold.close());
  const before = (await cold.inspect()).snapshot;
  assert.equal(before.head.phase, "PENDING_ADVANCE");
  for (const prefix of ["MATERIAL#", "KEY#"])
    assert.equal(
      before.records.filter((r) => r.key.startsWith(prefix)).length,
      2,
    );
  assert.equal(
    (await cold.reserve(attempt.intent, attempt.authorization)).classification,
    "EXACT_REPLAY",
  );
  const changed = authorize(f, f.advance(current, 4), cold.scope);
  assert.equal(
    (await cold.reserve(changed.intent, changed.authorization)).classification,
    "CONFLICT",
  );
  assert.deepEqual(C((await cold.inspect()).snapshot), C(before));
});

test("restoring the ledger and its unchanged pins is coherent but proves no antirollback", async (t) => {
  const { f, config, ledger } = setup(t),
    path = join(config.directory, "ledger.sqlite");
  const old = readFileSync(path);
  await boot(f, ledger);
  await ledger.close();
  writeFileSync(path, old);
  const cold = open({ ...config, fault: null });
  t.after(() => cold.close());
  const state = await cold.inspect();
  assert.equal(state.snapshot.head.revision, "0");
  assert.deepEqual(Object.values(state.gates), Array(8).fill(false));
});

test("configuration digest and physical path are pinned; observed changes seal an open instance", async (t) => {
  const { config, ledger, parentDirectory } = setup(t);
  const alias = join(parentDirectory, "alias");
  symlinkSync(config.directory, alias);
  assert.throws(() => open({ ...config, directory: alias, fault: null }));
  assert.throws(() =>
    open({ ...config, configurationSha256: "0".repeat(64), fault: null }),
  );
  const path = join(config.directory, "configuration.json"),
    bytes = readFileSync(path);
  writeFileSync(path, Buffer.concat([bytes, Buffer.from(" ")]));
  await assert.rejects(ledger.inspect());
  writeFileSync(path, bytes);
  await assert.rejects(ledger.inspect());
});
