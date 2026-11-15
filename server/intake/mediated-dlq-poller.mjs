// Candidate integration: the supplied client must be bound to the trusted
// mediator and the poller to an inspected queue and durable ingress. Neither
// this module nor a successful response proves fencing, a drained queue,
// suppression replay, permission to send, or permission to delete.
import { randomUUID } from 'node:crypto';

export function createExperimentalMediatedDlqPoller({ mediator, poller, sendFlow, recovery }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || !mediator || !['dlqClaimSession', 'dlqBegin', 'dlqComplete', 'dlqAcknowledge'].every(name => typeof mediator[name] === 'function') || typeof poller?.pollOnce !== 'function' || typeof poller?.closeAndWait !== 'function' || (sendFlow !== undefined && (typeof sendFlow?.worker !== 'function' || typeof sendFlow?.sesTest !== 'function')) || (recovery !== undefined && typeof recovery?.drain !== 'function')) throw new Error('mediated DLQ unavailable');
  let closed = false, busy = false, uncertain = false, started = false, active = null, shutdown = null;
  const check = () => { if (closed || uncertain || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediated DLQ unavailable'); };
  async function transition(method, input) {
    check();
    const result = await mediator[method](input);
    check();
    if (!result || result.transport !== 'RESPONSE_RECEIVED' || result.clean !== false || result.admission !== false || result.ack !== false) throw new Error('mediated DLQ unavailable');
  }
  async function section(kind, operation, project) {
    check();
    if (busy || !started) throw new Error('mediated DLQ unavailable');
    busy = true;
    let finish;
    active = new Promise(resolve => { finish = resolve; });
    const input = Object.freeze({ reservationId: randomUUID(), kind });
    try {
      await transition('dlqBegin', input);
      // Shutdown may have run after transition resolved but before this
      // continuation resumed. Never start a receive or send in that gap.
      check();
      const result = await operation();
      check();
      const projected = project(result);
      await transition('dlqComplete', input);
      await transition('dlqAcknowledge', input);
      // A stop can run after the transition validates its response but before
      // this continuation resumes; never report success across that boundary.
      check();
      return Object.freeze(projected);
    } catch {
      uncertain = true;
      const error = new Error('mediated DLQ requires reconciliation');
      error.reservationId = input.reservationId;
      throw error;
    } finally { busy = false; active = null; finish(); }
  }
  return Object.freeze({
    async start() {
      check();
      if (busy || started) throw new Error('mediated DLQ unavailable');
      busy = true;
      let finish;
      active = new Promise(resolve => { finish = resolve; });
      try {
        await transition('dlqClaimSession', undefined);
        check();
        started = true;
        return Object.freeze({ started: true, clean: false, deletePermitted: false });
      } catch {
        uncertain = true;
        throw new Error('mediated DLQ session requires reconciliation');
      } finally { busy = false; active = null; finish(); }
    },
    pollOnce() {
      return section('read', () => poller.pollOnce(), result => {
        if (!result || !['empty', 'persisted', 'duplicate'].includes(result.status) || result.clean !== false || result.deletePermitted !== false) throw new Error('mediated DLQ unavailable');
        return { status: result.status, clean: false, deletePermitted: false };
      });
    },
    worker(...args) {
      if (!sendFlow) throw new Error('mediated DLQ unavailable');
      return section('send', () => sendFlow.worker(...args), result => {
        if (result?.status !== 'accepted') throw new Error('mediated DLQ unavailable');
        return { status: 'accepted' };
      });
    },
    sesTest(...args) {
      if (!sendFlow) throw new Error('mediated DLQ unavailable');
      return section('send', () => sendFlow.sesTest(...args), result => {
        if (result?.status !== 'accepted') throw new Error('mediated DLQ unavailable');
        return { status: 'accepted' };
      });
    },
    drain() {
      if (!recovery) throw new Error('mediated DLQ unavailable');
      return section('recovery', () => recovery.drain(), result => {
        if (!result || !Number.isSafeInteger(result.examined) || result.examined < 0 || !Number.isSafeInteger(result.applied) || result.applied !== result.examined || result.quarantined !== 0 || Object.hasOwn(result, 'deferred') || (Object.hasOwn(result, 'remaining') && (typeof result.remaining !== 'boolean' || (result.examined === 0 && result.remaining))) || result.clean !== false || result.httpAcknowledgementPermitted !== false) throw new Error('mediated DLQ unavailable');
        return { examined: result.examined, applied: result.applied, quarantined: 0, ...(Object.hasOwn(result, 'remaining') ? { remaining: result.remaining } : {}), clean: false, httpAcknowledgementPermitted: false };
      });
    },
    closeAndWait() {
      if (shutdown) return shutdown;
      closed = true;
      // Close the inner receiver immediately so an in-flight receive cannot
      // enter the durable ingress after shutdown was requested.
      let inner;
      try { inner = Promise.resolve(poller.closeAndWait()).then(value => ({ value }), () => ({ failed: true })); }
      catch { inner = Promise.resolve({ failed: true }); }
      shutdown = (async () => {
        if (active) await active;
        const result = await inner;
        if (result.failed || result.value?.closed !== true || typeof result.value.uncertain !== 'boolean' || result.value.clean !== false || result.value.deletePermitted !== false) uncertain = true;
        else uncertain ||= result.value.uncertain;
        return Object.freeze({ closed: true, uncertain, clean: false, deletePermitted: false });
      })();
      return shutdown;
    },
  });
}
