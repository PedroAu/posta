// Experimental lifecycle only. No part of this runner attests process fencing,
// queue identity or persistence, and it must never enable production intake.
export function createExperimentalMediatedIntakeRunner({ reader, coordinator, onFailure, idleDelayMs, testPollTimeoutMs }) {
  if (process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME || typeof reader?.start !== 'function' || typeof reader?.pollOnce !== 'function' || typeof reader?.closeAndWait !== 'function' || typeof coordinator?.close !== 'function' || typeof onFailure !== 'function' || !Number.isSafeInteger(idleDelayMs) || idleDelayMs < 10 || idleDelayMs > 60000 || (testPollTimeoutMs !== undefined && (process.env.NODE_ENV !== 'test' || !Number.isSafeInteger(testPollTimeoutMs) || testPollTimeoutMs < 1 || testPollTimeoutMs > 20000))) throw new Error('mediated intake runner unavailable');
  let state = 'new', uncertain = false, failed = false, run = null, starting = null, stopping = null, wake = null;
  function notifyFailure() {
    try {
      // Notification must neither hold up containment nor cause an unhandled
      // rejection if an asynchronous notification fails.
      void Promise.resolve(onFailure()).catch(() => {});
    } catch { /* Failure notification cannot reopen intake. */ }
  }
  function delay() {
    return new Promise(resolve => {
      const timer = setTimeout(() => { wake = null; resolve(); }, idleDelayMs);
      wake = () => { clearTimeout(timer); wake = null; resolve(); };
    });
  }
  function fail() {
    uncertain = true;
    if (state === 'running' || state === 'starting') {
      failed = true;
      state = 'failed';
      notifyFailure();
      queueMicrotask(() => { void stop(); });
    }
  }
  async function loop() {
    try {
      while (state === 'running') {
        // This candidate's SQS receive is configured with waitTimeSeconds=0.
        // Observe the whole receive, signature verification and replay; expiry
        // initiates containment but never abandons the underlying operation.
        const watchdog = setTimeout(fail, testPollTimeoutMs ?? 20000);
        let result;
        try { result = await reader.pollOnce(); }
        finally { clearTimeout(watchdog); }
        if (state !== 'running') return;
        if (!result || !['empty', 'persisted', 'duplicate'].includes(result.status) || result.clean !== false || result.deletePermitted !== false) throw new Error('reader response unavailable');
        // The candidate does not delete messages, so even a duplicate must
        // be rate-limited rather than becoming a hot loop.
        await delay();
      }
    } catch {
      // An in-flight read may have affected visibility or committed an intent.
      // Closing admissions cannot establish that the result was clean.
      fail();
    }
  }
  function stop() {
    if (stopping) return stopping;
    state = 'stopping';
    wake?.();
    stopping = (async () => {
      try {
        const result = await reader.closeAndWait();
        if (result?.closed !== true || result.uncertain !== false || result.clean !== false || result.deletePermitted !== false) uncertain = true;
      } catch { uncertain = true; }
      if (starting) await starting;
      if (run) await run;
      try { await coordinator.close(); } catch { uncertain = true; }
      state = 'stopped';
      return Object.freeze({ stopped: true, uncertain, clean: false, admission: false, ack: false });
    })();
    return stopping;
  }
  return Object.freeze({
    async start() {
      if (state !== 'new' || process.env.NODE_ENV === 'production' || process.env.AWS_LAMBDA_FUNCTION_NAME) throw new Error('mediated intake runner unavailable');
      state = 'starting';
      let finish;
      starting = new Promise(resolve => { finish = resolve; });
      // Session acquisition and initial replay may hang before the poll loop.
      // Expiry signals containment but startup must settle before resources
      // can be released.
      const watchdog = setTimeout(fail, testPollTimeoutMs ?? 20000);
      try {
        const started = await reader.start();
        if (state !== 'starting' || started?.started !== true || started.clean !== false || started.deletePermitted !== false) throw new Error('reader startup unavailable');
        state = 'running';
        run = loop();
        return Object.freeze({ started: true, clean: false, admission: false, ack: false });
      } catch {
        uncertain = true;
        if (state === 'starting') { failed = true; state = 'failed'; notifyFailure(); queueMicrotask(() => { void stop(); }); }
        throw new Error('mediated intake requires reconciliation');
      } finally { clearTimeout(watchdog); starting = null; finish(); }
    },
    stop,
    status() { return Object.freeze({ state, uncertain, failed, clean: false, admission: false, ack: false }); },
  });
}
