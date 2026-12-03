import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createControlProbeObservations } from './bench/control-probe-observation.mjs';

test('QA HTTP503 and an interrupted HTTP200 body do not establish a prior successful control observation', async () => {
  let attempt = 0;
  const server = createServer((_req, response) => {
    attempt++;
    if (attempt === 1) { response.writeHead(503); response.end('unavailable'); }
    else if (attempt === 2) {
      response.writeHead(200, { 'content-length': '100' }); response.flushHeaders(); response.write('partial');
      setTimeout(() => response.destroy(), 25);
    } else { response.writeHead(200); response.end('{"status":"paused"}'); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const history = createControlProbeObservations(), outcomes = [];
  try {
    for (let index = 0; index < 4; index++) {
      let status = null, error = null;
      try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { signal: AbortSignal.timeout(3000) });
        status = response.status; await response.arrayBuffer();
      } catch { error = 'request-failed'; }
      outcomes.push({ status, error, ...history.record('one-stable-operation', status, error) });
    }
    assert.equal(outcomes[0].status, 503);
    assert.equal(outcomes[1].status, 200); assert.equal(outcomes[1].error, 'request-failed');
    assert.deepEqual(outcomes.map(row => row.controlAttempt), [1, 2, 3, 4]);
    assert.deepEqual(outcomes.map(row => row.priorHttpSuccessObserved), [false, false, false, true]);
    assert.deepEqual(outcomes.map(row => row.httpSuccessObserved), [false, false, true, true]);
    assert.deepEqual(outcomes.map(row => row.retryAfterObservedSuccess), [false, false, false, true]);
    assert.equal(history.record('different-operation', 200, null).priorHttpSuccessObserved, false);
    assert.equal(Object.hasOwn(outcomes[3], 'controlReplay'), false);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
