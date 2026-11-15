// Internal composition for a future trusted host supervisor. This module is
// deliberately not imported by index.mjs or exposed through createApp. A
// verifier supplied by its caller is a trust boundary, not proof of fencing.
import express from "express";
import { types } from "node:util";
import { capturePlainData } from "./plain-data.mjs";
import { createStoreFromValidatedConnection } from "./db.mjs";
import { createOperationRuntimeV2 } from "./operation-runtime-v2.mjs";
import { createAppCore } from "./app-core.mjs";
import { bindPrivateIntakeSendFence, requireBoundPrivateIntakeSendFence, assertBoundPrivateIntakeMain } from "./intake/private-async-spool.mjs";
import { requireSynchronousGuard } from "./intake/guard-result.mjs";
import { assertV2DeliveryAdapter } from "./v2-delivery-registry.mjs";

// The supervisor must already hold a non-revocable host fence, control the
// SQLite path/descriptors and supply a unique existing connection. These
// assumptions have NOT been demonstrated for the deployment environment.
// The checks below detect observed loss, not races inside a SQLite commit.
export async function bootstrapV2Core(configuration) {
  return bootstrapV2(configuration, false);
}

// Synthetic callers only. Production entry never consults caller-supplied
// env to decide whether an arbitrary send callback is acceptable.
export async function bootstrapV2CoreForTest(configuration) {
  if (process.env.NODE_ENV !== "test" || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error("Bootstrap V2 indisponível.");
  return bootstrapV2(configuration, true);
}

async function bootstrapV2(configuration, testOnly) {
  const input = capturePlainData(configuration, ["openExisting", "verifyHostFence", "identity", "env", "testPolicy", "verifySendFence", "withSendFence", "intakeSpool", "intakeScope", "intakePeer", "intakeFence", "send", "createProvider", "assertSendingAllowed"]);
  const identity = capturePlainData(input.identity, ["installationId", "hostId", "bootId"]);
  const env = capturePlainData(input.env);
  const policy = input.testPolicy === undefined ? undefined : capturePlainData(input.testPolicy, ["enabled", "owner", "sender"]);
  const funcs = [input.openExisting, input.verifyHostFence, input.verifySendFence, input.withSendFence, input.send, input.createProvider, input.assertSendingAllowed];
  if (funcs.some((fn) => typeof fn !== "function" || types.isProxy(fn) || types.isAsyncFunction(fn) && (fn === input.openExisting || fn === input.verifyHostFence))) throw new Error("Bootstrap V2 indisponível.");
  if (typeof env.APP_URL !== "string" || !env.APP_URL) throw new Error("Bootstrap V2 indisponível.");
  // Test-only compositions can exercise synthetic callbacks. Every other
  // composition must bind the exact internally issued V2 adapter, before
  // opening a database or admitting work. This does not attest its client,
  // credentials, exclusivity or permission to send.
  if (!testOnly) {
    try { assertV2DeliveryAdapter(input.send); }
    catch { throw new Error("Bootstrap V2 indisponível."); }
  }

  // Tests of unrelated V2 behavior may supply their own fence. A deployment
  // composition must bind the actual private spool and its coordinator lock.
  if (!testOnly && input.intakeFence === undefined) throw new Error("Bootstrap V2 indisponível.");
  let intakeFence;
  if (input.intakeSpool !== undefined || input.intakeScope !== undefined || input.intakePeer !== undefined || input.intakeFence !== undefined) {
    const scope = capturePlainData(input.intakeScope);
    if (scope.installationId !== identity.installationId) throw new Error("Bootstrap V2 indisponível.");
    if (input.intakeFence !== undefined) {
      if (input.intakeSpool !== undefined || input.intakePeer !== undefined) throw new Error("Bootstrap V2 indisponível.");
      intakeFence = requireBoundPrivateIntakeSendFence(input.intakeFence, scope, input.withSendFence);
    } else {
      if (input.intakePeer === undefined && !testOnly) throw new Error("Bootstrap V2 indisponível.");
      intakeFence = bindPrivateIntakeSendFence(input.intakeSpool, scope, input.withSendFence, input.intakePeer);
    }
  } else if (!testOnly) {
    throw new Error("Bootstrap V2 indisponível.");
  }

  let generation;
  let poisoned = false;
  let stopping = false;
  function assertHostFence() {
    if (poisoned) throw new Error("Bootstrap V2 indisponível.");
    try {
      if (testOnly && (process.env.NODE_ENV !== "test" || process.env.AWS_LAMBDA_FUNCTION_NAME)) throw new Error("invalid test mode");
      const proof = input.verifyHostFence();
      if (!proof || typeof proof.then === "function" || proof.valid !== true || proof.held !== true || typeof proof.generation !== "string" || !proof.generation || (generation !== undefined && proof.generation !== generation)) throw new Error("invalid fence");
      generation = proof.generation;
    } catch {
      poisoned = true;
      throw new Error("Bootstrap V2 indisponível.");
    }
  }

  let raw;
  try {
    assertHostFence();
    raw = input.openExisting();
    if (!raw || typeof raw.then === "function" || raw.isTransaction !== false || typeof raw.close !== "function") throw new Error("invalid connection");
    if (input.intakeFence !== undefined) assertBoundPrivateIntakeMain(intakeFence, raw);
    assertHostFence();
    const store = await createStoreFromValidatedConnection(raw);
    assertHostFence();
    // Every V2 send-section verification also checks the *same* host fence
    // and generation pinned at bootstrap. Checking host authority only at the
    // start/end of a tick would allow a second send after it was lost during
    // the first asynchronous adapter call. These checks detect observed loss;
    // they do not keep the fence held across the check-to-commit window.
    const verifySendFence = (capability) => {
      assertHostFence();
      intakeFence?.assertActive(capability);
      const result = input.verifySendFence(capability);
      assertHostFence();
      return result;
    };
    const withSendFence = (callback, tenant) => {
      assertHostFence();
      const runSendSection = intakeFence?.withSendFence ?? input.withSendFence;
      return runSendSection((capability) => {
        assertHostFence();
        return callback(capability);
      }, tenant);
    };
    const send = (job) => {
      if (stopping) throw new Error("Bootstrap V2 indisponível.");
      assertHostFence();
      requireSynchronousGuard(input.assertSendingAllowed(), "Envio indisponível.");
      assertHostFence();
      intakeFence?.assertReady();
      intakeFence?.assertTenant(job.tenant);
      intakeFence?.assertActive();
      return input.send(job);
    };
    const runtime = await createOperationRuntimeV2({ store, identity, appUrl: env.APP_URL, testPolicy: policy, verifySendFence, withSendFence, send });
    assertHostFence();
    const core = createAppCore({ env }, { store, operationRuntime: runtime, createProvider: input.createProvider, assertStartupAuthority: assertHostFence, assertSendingAllowed: () => { assertHostFence(); return input.assertSendingAllowed(); } });
    assertHostFence();

    // Refuse new work if loss is observed; this is not fencing against a host
    // administrator or a process already inside a critical section.
    const app = express();
    let active = 0;
    let closed = false;
    app.use((req, res, next) => {
      try { if (closed || stopping) throw new Error("closed"); assertHostFence(); }
      catch { return res.status(503).json({ error: "Operação indisponível." }); }
      active++;
      let ended = false;
      const release = () => { if (!ended) { ended = true; active--; } };
      res.once("finish", release);
      res.once("close", release);
      next();
    });
    app.use(core.app);
    async function tick() {
      if (closed || stopping) throw new Error("Bootstrap V2 indisponível.");
      assertHostFence();
      active++;
      try { const value = await core.tick(); assertHostFence(); return value; }
      finally { active--; }
    }
    function stopAdmissions() { stopping = true; }
    function close() {
      if (closed) return;
      // Stop admissions even when existing work or an uncertain attempt prevents
      // closing the connection. A later close may complete after draining.
      stopAdmissions();
      // A response can close before its async handler returns. V2 keeps the
      // lease while such work is in flight; do not close its database early.
      if (active || store.db.isTransaction !== false || store.db.prepare("SELECT 1 FROM meta WHERE key LIKE 'posta_maintenance_lease:%' LIMIT 1").get() || store.db.prepare("SELECT 1 FROM maintenance_send_attempts WHERE state='prepared' LIMIT 1").get()) throw new Error("Operações ainda em andamento.");
      closed = true;
      store.db.close();
    }
    return Object.freeze({ app, tick, stopAdmissions, close, startedInMaintenance: core.startedInMaintenance });
  } catch {
    // The opener transfers ownership only for a connection with no transaction.
    // Do not roll back a transaction that might belong to its caller.
    try { if (raw && raw.isTransaction === false) raw.close(); } catch {}
    throw new Error("Bootstrap V2 indisponível.");
  }
}
