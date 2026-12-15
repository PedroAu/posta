import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { on, once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  beginContinuityObservation,
  finishContinuityObservation,
} from "../server/intake/operational-spool-key-continuity.mjs";
import { continuityDigest as H } from "../server/intake/spool-key-continuity-contract.mjs";
import { createContinuityEngineFixture } from "./helpers/spool-key-continuity-engine-fixture.mjs";
import { provisionSyntheticContinuityComposition } from "./helpers/synthetic-continuity-ledger.mjs";

const worker = new URL("./helpers/synthetic-continuity-composition-process.mjs", import.meta.url);
const noCapabilities = Array(8).fill(false);
const expiredByMs = 120_000;

function setup(t) {
  assert.equal(process.env.AWS_LAMBDA_FUNCTION_NAME, undefined);
  const flags = { NODE_ENV: "test", POSTA_TEST_SLICE: "1" };
  const prior = Object.fromEntries(Object.keys(flags).map((key) => [key, process.env[key]]));
  Object.assign(process.env, flags);
  const children = [];
  const parentDirectory = mkdtempSync(join(realpathSync(tmpdir()), "posta-continuity-pipeline-"));
  t.after(async () => {
    try {
      await Promise.all(children.map(({ child, exited }) => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        return exited;
      }));
      rmSync(parentDirectory, { recursive: true, force: true });
    } finally {
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
  const fixture = createContinuityEngineFixture();
  const config = provisionSyntheticContinuityComposition({
    parentDirectory,
    snapshot: fixture.snapshot,
    initialSource: fixture.initialSource,
    signingKeys: Object.fromEntries(
      ["auditor", "witness", "continuity"].map((role) => [role, fixture.keys[role].privateKey]),
    ),
    fenceDomainId: "pipeline-fence",
  });

  async function start(fault = "none", offset = 0) {
    const child = fork(worker, [config.directory, config.compositionSha256, fault], {
      env: { ...flags, PATH: process.env.PATH, POSTA_CONTINUITY_SYNTHETIC_CLOCK_OFFSET_MS: String(offset) },
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    });
    const exited = once(child, "exit");
    children.push({ child, exited });
    const messages = on(child, "message", { close: ["exit"], signal: AbortSignal.timeout(20_000) });
    async function next(phase) {
      const { value } = await messages.next();
      assert.equal(value?.[0].phase, phase);
      return value[0];
    }
    const ready = await next("ready");
    return {
      scope: ready.scope,
      send: (message) => child.send(message),
      next,
      exited,
      kill: () => assert.equal(child.kill("SIGKILL"), true),
      async request(message) {
        child.send(message);
        return (await next("result")).result;
      },
    };
  }

  function signed(attempt, scope) {
    const now = Date.now();
    const intent = { ...attempt.intent, originFence: scope, issuedAt: new Date(now - 1000).toISOString(),
      expiresAt: new Date(now + 60_000).toISOString() };
    return { intent, authorization: fixture.authorize(intent, attempt.authorization?.sourceArtifacts) };
  }

  function effects() {
    const source = new DatabaseSync(join(config.directory, "source.sqlite"), { readOnly: true });
    const witness = new DatabaseSync(join(config.directory, "witness.sqlite"), { readOnly: true });
    try {
      const saved = source.prepare("SELECT bytes FROM synthetic_continuity_source").get();
      return {
        source: JSON.parse(Buffer.from(saved.bytes)).items.filter((item) => item.sk.S.startsWith("OP#")).length,
        witness: witness.prepare("SELECT count(*) n FROM spool_key_witness_commands").get().n,
      };
    } finally {
      witness.close();
      source.close();
    }
  }

  async function observe(client, attemptId, expectedHead = null) {
    const anchor = fixture.snapshot.anchor;
    const handle = beginContinuityObservation({
      attemptId,
      expectedHead,
      pins: {
        anchorSha256: H("anchor", anchor),
        authorityDomainId: anchor.authorityDomainId,
        continuityIncarnationId: anchor.continuityIncarnationId,
        continuityKeySha256: anchor.trustKeys.continuityKeySha256,
      },
      publicKey: fixture.keys.continuity.publicKey,
      timeoutMs: 5000,
    });
    const reply = await client.request({ method: "observe", request: handle.request });
    const now = Date.now();
    return finishContinuityObservation(handle, Buffer.from(reply, "base64url"), { lowerMs: now, upperMs: now });
  }

  return { fixture, start, signed, effects, observe };
}

test("a latched revocation survives lost reply after witness commit and a second owner death during recovery", {
  timeout: 25_000,
}, async (t) => {
  const { fixture, start, signed, effects, observe } = setup(t);
  const initial = await start();
  const boot = await initial.request({ method: "execute", ...signed(fixture.bootstrap(), initial.scope) });
  assert.equal(boot.outcome, "COMMITTED");
  const { snapshot: current } = await initial.request({ method: "inspect" });

  const owner = await start("after-do");
  const advance = signed(fixture.advance(current), owner.scope);
  const attemptId = advance.intent.attemptId;
  const recovery = { method: "reconcile", attemptId };
  owner.send({ method: "execute", ...advance });
  assert.deepEqual(await owner.exited, [null, "SIGKILL"]);
  const committedEffects = { source: 1, witness: 2 };
  assert.deepEqual(effects(), committedEffects);

  const revoker = await start();
  const pending = await revoker.request({ method: "inspect" });
  assert.equal(pending.snapshot.head.phase, "PENDING_ADVANCE");
  assert.equal(pending.snapshot.head.pendingAttemptId, attemptId);
  assert.equal(pending.sourceHead.version, "1");
  assert.deepEqual(pending.witnessHead, pending.sourceHead);
  const revocation = signed(fixture.revoke(pending.snapshot), revoker.scope);
  const latch = await revoker.request({ method: "revoke", ...revocation });
  assert.equal(latch.outcome, "COMMITTED");
  assert.deepEqual(Object.values(latch.gates), noCapabilities);
  const latched = (await revoker.request({ method: "inspect" })).snapshot;
  assert.equal(latched.head.phase, "PENDING_ADVANCE");
  assert.equal(latched.head.terminalDirective.commandId, revocation.intent.commandId);
  assert.ok(!latched.records.some((row) => row.key === `RESULT#${attemptId}`));
  const afterLatch = await observe(revoker, attemptId);
  assert.equal(afterLatch.payload.view, "PENDING");
  assert.equal(afterLatch.payload.attemptStatus, "PENDING");
  assert.deepEqual(Object.values(afterLatch.gates), noCapabilities);

  assert.ok(Date.now() + expiredByMs > Date.parse(advance.intent.expiresAt));
  const first = await start("hold-after-source", expiredByMs);
  first.send(recovery);
  await first.next("held-source");
  const second = await start("signal-lock-contention", expiredByMs);
  assert.notEqual(second.scope.ownerInstanceId, first.scope.ownerInstanceId);
  second.send(recovery);
  await second.next("lock-contended");
  assert.deepEqual(effects(), committedEffects);
  first.kill();
  assert.deepEqual(await first.exited, [null, "SIGKILL"]);

  const { result } = await second.next("result");
  assert.equal(result.outcome, "COMMITTED");
  assert.deepEqual(Object.values(result.gates), noCapabilities);
  const expiredReplay = await second.request(recovery);
  assert.equal(expiredReplay.classification, "EXACT_REPLAY");
  assert.equal(expiredReplay.outcome, "NOT_SUBMITTED");
  assert.deepEqual(Object.values(expiredReplay.gates), noCapabilities);
  const reader = await start();
  const end = await reader.request({ method: "inspect" });
  assert.equal(end.snapshot.head.phase, "REVOKED");
  assert.equal(end.snapshot.head.revision, "5");
  assert.equal(end.snapshot.head.pendingAttemptId, null);
  assert.deepEqual(end.snapshot.head.activeKeys, []);
  assert.deepEqual(end.snapshot.head.terminalDirective, latched.head.terminalDirective);
  const results = end.snapshot.records.filter((row) => row.key === `RESULT#${attemptId}`);
  assert.equal(results.length, 1);
  assert.equal(end.snapshot.records.filter((row) => row.key === `COMMAND#${revocation.intent.commandId}`).length, 1);
  const fence = results[0].value.evidence.executionFence;
  assert.equal(fence.mode, "recovery");
  assert.equal(fence.predecessorScopeId, owner.scope.scopeId);
  assert.equal(fence.ownerInstanceId, second.scope.ownerInstanceId);
  assert.equal(fence.scopeId, second.scope.scopeId);
  assert.deepEqual(end.sourceHead, pending.sourceHead);
  assert.deepEqual(end.witnessHead, pending.witnessHead);
  const replay = await reader.request(recovery);
  assert.equal(replay.outcome, "NOT_SUBMITTED");
  assert.equal(replay.classification, "EXACT_REPLAY");
  assert.deepEqual(Object.values(replay.gates), noCapabilities);
  const terminal = await observe(reader, attemptId);
  assert.equal(terminal.payload.view, "TERMINAL");
  assert.equal(terminal.payload.attemptStatus, "CONFIRMED");
  assert.deepEqual(Object.values(terminal.gates), noCapabilities);
  await assert.rejects(observe(reader, attemptId, afterLatch.payload.head));
  assert.deepEqual(await reader.request({ method: "inspect" }), end);
  assert.deepEqual(effects(), committedEffects);
});
