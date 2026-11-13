// Internal composition for the V2 operation lifecycle. The bootstrap, identity,
// fence and provider supplied here must be trusted; this module does not attest
// them and must not be exposed as runtime configuration or an HTTP option.
import { createMaintenanceV2 } from "./maintenance-v2.mjs";
import { createV2SendFlow } from "./send-v2-flow.mjs";
import { types } from "node:util";
import { capturePlainData } from "./plain-data.mjs";
import { assertExperimentalWorkerSendClient } from "./intake/peer-channel.mjs";

// Only this module can issue a runtime binding. Object identity matters: two
// connections to the same file do not share a transaction or a lease.
const runtimeBindings = new WeakMap();

export function assertRuntimeStoreBinding(runtime, store) {
  const binding = runtimeBindings.get(runtime);
  if (!binding || binding.store !== store) throw new Error("Composição V2 inválida.");
  const descriptor = Object.getOwnPropertyDescriptor(store, "db");
  if (!descriptor || !("value" in descriptor) || descriptor.value !== binding.db || !Object.isFrozen(store)) throw new Error("Composição V2 inválida.");
}

export function assertExperimentalWorkerExecutorBinding(runtime, store, mainDb, withSendFence) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('Composição V2 inválida.');
  assertRuntimeStoreBinding(runtime, store);
  const binding = runtimeBindings.get(runtime);
  if (binding.remote || binding.db !== mainDb || binding.withSendFence !== withSendFence) throw new Error('Composição V2 inválida.');
}

// Experimental application-side adapter: dispatch is routed to a separately
// authenticated coordinator; local test sends remain closed. This does not
// authenticate the peer or prove host/provider fencing.
export function createExperimentalRemoteWorkerRuntime(runtime, store, client) {
  if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('Composição V2 inválida.');
  assertRuntimeStoreBinding(runtime, store);
  assertExperimentalWorkerSendClient(client);
  const binding = runtimeBindings.get(runtime);
  const wrapped = Object.freeze({
    ...runtime,
    withHttpWork(req, fn) {
      if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof fn !== 'function') throw new Error('Operação indisponível.');
      return runtime.withHttpWork(req, () => fn(Object.freeze({ sendTest() { throw new Error('Teste indisponível.'); } })));
    },
    async runWorker(value) {
      if (process.env.NODE_ENV !== 'test' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('Operação indisponível.');
      const job = capturePlainData(value, ['tenant', 'jobId']);
      if (Object.keys(job).length !== 2) throw new Error('Operação indisponível.');
      const result = await client.dispatch(job.tenant, job.jobId);
      if (result.status !== 'accepted') throw new Error('Tentativa requer reconciliação.');
      return Object.freeze({ status: 'accepted' });
    },
  });
  runtimeBindings.set(wrapped, Object.freeze({ ...binding, remote: true }));
  return wrapped;
}

export async function createOperationRuntimeV2(config) {
  const inputs = capturePlainData(config, ["store", "identity", "appUrl", "testPolicy", "verifySendFence", "withSendFence", "send"]);
  const { store, appUrl, verifySendFence, withSendFence, send } = inputs;
  const identity = capturePlainData(inputs.identity, ["installationId", "hostId", "bootId"]);
  const testPolicy = inputs.testPolicy === undefined ? undefined : capturePlainData(inputs.testPolicy, ["enabled", "owner", "sender"]);
  if (!store || typeof store !== "object" || types.isProxy(store) || ![Object.prototype, null].includes(Object.getPrototypeOf(store))) throw new Error("Composição V2 inválida.");
  const descriptors = Object.getOwnPropertyDescriptors(store);
  if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string" || !("value" in descriptors[key]))) throw new Error("Composição V2 inválida.");
  const descriptor = descriptors.db;
  if (!descriptor || !descriptor.value || types.isProxy(descriptor.value) || [verifySendFence, withSendFence, send].some((value) => value !== undefined && types.isProxy(value))) throw new Error("Composição V2 inválida.");
  // Freezing the top-level store prevents a later reassignment of db or a
  // domain method after the binding was issued. It does not restrict code
  // that already holds the raw SQLite connection or replace host fencing.
  Object.freeze(store);
  const boundDb = descriptor.value;
  const maintenance = await createMaintenanceV2({ store, identity, appUrl, testPolicy, verifySendFence });
  const flow = createV2SendFlow({ maintenance, withSendFence, send });
  const requests = new WeakMap();

  // Bootstrap calls this before any writes performed by app initialization.
  // Failure to finish initialization deliberately retains the exact lease.
  function acquireStartup() {
    const token = maintenance.acquire("startup");
    if (!token) return null;
    return () => maintenance.release(token);
  }

  function admitHttp(req, res, next) {
    if (requests.has(req)) return res.status(503).json({ error: "Operação indisponível." });
    let token;
    try { token = maintenance.acquire("http", req); }
    catch { return res.status(503).json({ error: "Operação indisponível." }); }
    if (!token) return res.status(503).json({ error: "Posta em manutenção." });
    const state = { token, pending: 0, terminal: false, released: false, works: new Set() };
    requests.set(req, state);
    function settle() {
      if (!state.terminal || state.pending || state.released) return;
      try { maintenance.release(token); state.released = true; }
      catch { /* Preserve the lease and attempt for reconciliation. */ }
    }
    state.settle = settle;
    res.once("finish", () => { state.terminal = true; settle(); });
    res.once("close", () => { state.terminal = true; settle(); });
    next();
  }

  async function withHttpWork(req, fn) {
    const state = requests.get(req);
    if (!state || state.terminal || state.released || typeof fn !== "function") throw new Error("Operação indisponível.");
    const work = maintenance.beginHttpWork(state.token, req);
    state.pending++;
    state.works.add(work);
    const context = Object.freeze({
      sendTest(input) {
        if (!state.works.has(work)) throw new Error("Trabalho HTTP indisponível.");
        return flow.sesTest(state.token, req, work, input);
      },
    });
    let result;
    let failure;
    let failed = false;
    try { result = await fn(context); }
    catch (error) { failed = true; failure = error; }
    // When an attempt is still prepared, endHttpWork fails deliberately and
    // the lease remains open rather than claiming that the work is drained.
    try {
      maintenance.endHttpWork(state.token, work);
      state.works.delete(work);
      state.pending--;
      state.settle();
    } catch {
      state.works.delete(work);
      throw Object.assign(new Error("Operação requer reconciliação."), { status: 503 });
    }
    if (failed) throw failure;
    return result;
  }

  async function runWorker(job) {
    const token = maintenance.acquire("worker");
    if (!token) throw new Error("Posta em manutenção.");
    try { return await flow.worker(token, job); }
    finally {
      // Never remove a lease whose attempt remains prepared after uncertainty.
      maintenance.release(token);
    }
  }

  // The outer tick is also an operation: scheduler/local simulation mutations
  // cannot continue invisibly when maintenance is activated. Individual real
  // sends hold their own nested V2 operation and the exclusive send fence.
  async function withWorkerWork(fn) {
    if (typeof fn !== "function") throw new Error("Operação indisponível.");
    const token = maintenance.acquire("worker");
    if (!token) return;
    try { return await fn(); }
    finally { maintenance.release(token); }
  }

  // Trusted internal composition only. A synchronous transaction may use the
  // verifier immediately before commit, while this operation lease and the
  // externally supplied fence are held. This does not prove host fencing.
  async function withScheduleWork(fn, tenant) {
    if (typeof fn !== "function" || typeof withSendFence !== "function") throw new Error("Agendamento indisponível.");
    const token = maintenance.acquire("worker");
    if (!token) throw new Error("Posta em manutenção.");
    let active = true, entered = false, completed = false, result, section;
    try {
      await withSendFence((fence) => {
        if (!active || entered) throw new Error("Guarda de agendamento indisponível.");
        entered = true;
        section = maintenance.openSendSection(fence);
        const assertGuard = () => {
          if (!active) throw new Error("Guarda de agendamento indisponível.");
          maintenance.assertWorkerWork(token);
          maintenance.assertSendSection(section);
        };
        assertGuard();
        result = fn(assertGuard);
        if (result && typeof result.then === "function") throw new Error("Transação assíncrona indisponível.");
        assertGuard();
        completed = true;
        return result;
      }, tenant);
      if (!entered || !completed) throw new Error("Guarda de agendamento indisponível.");
      return result;
    } finally {
      active = false;
      if (section) maintenance.closeSendSection(section);
      maintenance.release(token);
    }
  }

  const runtime = Object.freeze({ acquireStartup, admitHttp, withHttpWork, withWorkerWork, withScheduleWork, runWorker });
  runtimeBindings.set(runtime, Object.freeze({ store, db: boundDb, withSendFence }));
  return runtime;
}
