import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { bindPrivateIntakeSendFence, createPrivateOrderedAsyncSpool, createAsyncIntakeCoordinator, reconcilePrivateOrderedSpoolCommit } from "../server/intake/private-async-spool.mjs";
import { privateIntakeFixture } from "./helpers/private-intake-fixture.mjs";

test("interrupted one-click request survives restart and vetoes dispatch after reconciliation and retry", { timeout: 15000 }, async t => {
  const f = privateIntakeFixture({ ordered: true });
  t.after(() => f.close());
  await f.coordinator.close();
  const existing = { dir: dirname(f.spoolPath), genesis: f.genesis };
  const child = fork(new URL("./helpers/unsubscribe-crash-worker.mjs", import.meta.url),
    [existing.dir, JSON.stringify(existing.genesis)], { stdio: ["ignore", "ignore", "pipe", "ipc"], execArgv: [] });
  const exited = once(child, "exit");
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); await exited; });
  const [ready] = await once(child, "message");
  assert.equal(ready.phase, "listening");
  const checkpoint = once(child, "message");
  const response = fetch(`http://127.0.0.1:${ready.port}/u/fixture-secret-token/one-click`, {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click", signal: AbortSignal.timeout(10000),
  }).then(r => r.status, () => "disconnected");
  const [receipt] = await checkpoint;
  assert.equal(receipt.phase, "committed");
  assert.equal(f.external.prepare("SELECT state FROM state").get().state, "PREPARED");
  child.kill("SIGKILL");
  assert.deepEqual(await exited, [null, "SIGKILL"]);
  assert.equal(await response, "disconnected");
  const snapshot = new DatabaseSync(f.spoolPath, { readOnly: true });
  t.after(() => snapshot.close());
  const rows = () => snapshot.prepare("SELECT id,kind,state FROM intake_spool_intents").all();
  const before = rows();
  assert.equal(before.length, 1);
  assert.equal(before[0].kind, "unsubscribe");
  assert.equal(before[0].state, "pending");
  const recovered = await reconcilePrivateOrderedSpoolCommit(f.spoolOptions, f.withGlobalLock);
  assert.deepEqual(recovered, { reconciled: true, operationId: receipt.operationId, clean: false, httpAcknowledgementPermitted: false });
  assert.equal(f.external.prepare("SELECT state FROM state").get().state, "CONFIRMED");
  const next = privateIntakeFixture({ ordered: true }, existing);
  t.after(() => next.close());
  const gate = bindPrivateIntakeSendFence(next.spool, next.scope, next.withGlobalLock);
  let calls = 0;
  await assert.rejects(gate.withSendFence(() => { calls++; }, "t"));
  const retry = await next.coordinator.submitUnsubscribe("fixture-secret-token");
  assert.equal(retry.status, "duplicate");
  assert.equal(retry.httpAcknowledgementPermitted, false);
  assert.deepEqual(rows(), before);
  await assert.rejects(gate.withSendFence(() => { calls++; }, "t"));
  assert.equal(calls, 0);
});

test("send veto shares the ingress lock and expires when the callback finishes", async t => {
  const f = privateIntakeFixture({ ordered: true });
  t.after(() => f.close());
  assert.throws(() => bindPrivateIntakeSendFence(f.spool, { ...f.scope, storeId: "other" }, f.withGlobalLock));
  assert.throws(() => bindPrivateIntakeSendFence(f.spool, f.scope, async fn => fn({})));
  const gate = bindPrivateIntakeSendFence(f.spool, f.scope, f.withGlobalLock);
  await assert.rejects(gate.withSendFence(() => assert.fail(), "other"));
  let saved;
  await gate.withSendFence(async capability => {
    saved = capability;
    gate.assertActive(capability);
    assert.throws(() => gate.assertActive({}));
    await assert.rejects(f.coordinator.submitUnsubscribe("fixture-secret-token"));
  }, "t");
  assert.throws(() => gate.assertActive(saved));
  assert.equal((await f.coordinator.submitUnsubscribe("fixture-secret-token")).status, "persisted");
});

test("restored empty spool with an older journal cannot admit a send", async t => {
  const f = privateIntakeFixture({ ordered: true });
  t.after(() => f.close());
  const clonePath = join(dirname(f.spoolPath), "old.sqlite");
  copyFileSync(f.spoolPath, clonePath);
  await f.coordinator.submitUnsubscribe("fixture-secret-token");
  await f.coordinator.close();
  const clone = createPrivateOrderedAsyncSpool({ ...f.spoolOptions, spoolPath: clonePath });
  const coordinator = createAsyncIntakeCoordinator({ spool: clone, withGlobalLock: f.withGlobalLock,
    resolveToken() { throw Error("unexpected lookup"); }, verifySns() { throw Error("unexpected event"); } });
  t.after(() => coordinator.close());
  const gate = bindPrivateIntakeSendFence(clone, f.scope, f.withGlobalLock);
  let sends = 0;
  await assert.rejects(gate.withSendFence(() => { sends++; }, "t"), /spool authority unavailable/);
  assert.equal(sends, 0);
  assert.equal(clone.status().uncertain, true);
});
