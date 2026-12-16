// One waiting request for the closed HTTP lab, never an operational receiver.
import assert from 'node:assert/strict';

export function installIngressHttpWait(server, { observe, onGap, maxBodyBytes, waitMs }) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.ok(!process.env.AWS_LAMBDA_FUNCTION_NAME && !server.listening);
  assert.ok(Number.isSafeInteger(maxBodyBytes) && maxBodyBytes > 0);
  assert.ok(Number.isSafeInteger(waitMs) && waitMs > 0 && waitMs <= 2_147_483_647);
  const [dispatch, extra] = server.listeners('request');
  assert.equal(typeof dispatch, 'function');
  assert.equal(extra, undefined);
  server.off('request', dispatch);
  let active = false, closed = false, pending;

  function refuse(res) {
    if (res.destroyed) return;
    res.writeHead(503, { 'Cache-Control': 'no-store', Connection: 'close' });
    res.end('Service Unavailable');
  }

  function detach() {
    const request = pending;
    pending = undefined;
    clearTimeout(request.timer);
    request.res.off('close', request.disconnect);
    return request;
  }

  function fail(reason) {
    closed = true;
    onGap(reason);
    if (pending) refuse(detach().res);
  }

  server.on('request', (req, res) => {
    if (closed) return refuse(res);
    if (!active) {
      observe(req, res);
      active = true;
      return dispatch(req, res);
    }
    if (pending) {
      fail('capacity');
      return refuse(res);
    }
    const length = req.headers['content-length'];
    if (req.headers['transfer-encoding'] !== undefined || !/^\d+$/.test(length ?? '') ||
        Number(length) > maxBodyBytes) {
      fail('body-size');
      return refuse(res);
    }
    observe(req, res);
    const disconnect = () => fail('disconnect');
    const timer = setTimeout(() => fail('timeout'), waitMs);
    timer.unref();
    res.once('close', disconnect);
    pending = { req, res, disconnect, timer, deadline: performance.now() + waitMs };
  });

  // Call after the active client has consumed the complete 503.
  return Object.freeze({
    release() {
      assert.ok(active);
      active = false;
      if (!pending) return false;
      if (pending.res.destroyed) {
        fail('disconnect');
        return false;
      }
      if (performance.now() >= pending.deadline) {
        fail('timeout');
        return false;
      }
      const { req, res } = detach();
      active = true;
      dispatch(req, res);
      return true;
    },
  });
}
