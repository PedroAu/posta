import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import { test } from "node:test";
import { createExperimentalIntakeServer, createIntakeServer } from "../server/intake/receiver.mjs";
import { parseStrictJson } from "../server/intake/strict-json.mjs";
import { validateOneClick } from "../server/intake/protocol.mjs";

test("one-click requires precisely one RFC 8058 field in both encodings", async () => {
  await validateOneClick("application/x-www-form-urlencoded", Buffer.from("List-Unsubscribe=One-Click"));
  for (const body of ["List-Unsubscribe=One-Click&List-Unsubscribe=One-Click", "List-Unsubscribe=One-Click&other=x", "List-Unsubscribe=One-Click%", "List-Unsubscribe=One-Click=extra", "List-Unsubscribe=one-click", "List-Unsubscribe=%FF"]) {
    await assert.rejects(validateOneClick("application/x-www-form-urlencoded", Buffer.from(body)));
  }
  const boundary = "fixture-boundary";
  const multipart = (parts) => Buffer.from(parts.map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`).join("") + `--${boundary}--\r\n`);
  await validateOneClick(`multipart/form-data; boundary=${boundary}`, multipart([["List-Unsubscribe", "One-Click"]]));
  await assert.rejects(validateOneClick(`multipart/form-data; boundary=${boundary}`, multipart([["List-Unsubscribe", "One-Click"], ["List-Unsubscribe", "One-Click"]])));
  await assert.rejects(validateOneClick(`multipart/form-data; boundary=${boundary}`, Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="List-Unsubscribe"; filename="a"\r\n\r\nOne-Click\r\n--${boundary}--\r\n`)));
  await assert.rejects(validateOneClick(`multipart/form-data; boundary=${boundary}`, multipart([["List-Unsubscribe", "One-Click"]]).subarray(0, -2)));
  await assert.rejects(validateOneClick("application/json", Buffer.from("{}")));
});

test("strict SNS JSON rejects duplicate names at any depth, including escaped names", () => {
  assert.deepEqual(parseStrictJson(Buffer.from('{"Type":"Notification","Message":"{\\"a\\":1}","meta":{"a":1}}')), { Type: "Notification", Message: '{"a":1}', meta: { a: 1 } });
  for (const text of ['{"Type":"Notification","Type":"Other"}', '{"Type":1,"\\u0054ype":2}', '{"outer":{"x":1,"x":2}}', '{"x":01}', '{"x":"\\q"}', '{"x":"\\ud800"}', '{"x":1} trailing']) assert.throws(() => parseStrictJson(Buffer.from(text)));
  assert.throws(() => parseStrictJson(Buffer.from([0xff])));
  assert.throws(() => parseStrictJson(Buffer.from(`${"[".repeat(67)}0${"]".repeat(67)}`)));
});

test("dedicated receiver never acknowledges before an operational coordinator exists", async () => {
  const server = createIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const secret = "fixture-secret-not-a-real-token";
  try {
    for (const [path, options, status] of [
      [`/u/${secret}`, {}, 503],
      [`/u/${secret}`, { method: "POST" }, 503],
      [`/u/${secret}/one-click`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" }, 503],
      [`/u/${secret}/one-click`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click&extra=1" }, 400],
      ["/webhooks/ses", { method: "POST", headers: { "content-type": "text/plain" }, body: '{"Type":"SubscriptionConfirmation","SubscribeURL":"https://example.invalid/"}' }, 503],
      ["/webhooks/ses", { method: "POST", headers: { "content-type": "text/plain" }, body: '{"Type":"Notification","Type":"Other"}' }, 400],
      ["/webhooks/ses", { method: "POST", headers: { "content-type": "text/plain" }, body: "x".repeat(2 * 1024 * 1024 + 1) }, 413],
    ]) {
      const response = await fetch(base + path, options);
      assert.equal(response.status, status);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      assert.equal((await response.text()).includes(secret), false);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("experimental receiver gives the same public response for a rejected and persisted token", async () => {
  const coordinator = { async submitUnsubscribe(token) { if (token === 'missing') throw new Error('intake channel unavailable'); return { status: 'persisted', clean: false, httpAcknowledgementPermitted: false }; }, async submitSns() {} };
  const server = createExperimentalIntakeServer({ headersTimeoutMs: 1000, bodyTimeoutMs: 1000, coordinator });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const responses = [];
    for (const token of ['missing', 'valid']) {
      const response = await fetch(`${base}/u/${token}/one-click`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
      responses.push({ status: response.status, body: await response.text() });
    }
    assert.deepEqual(responses, [{ status: 503, body: 'Service Unavailable' }, { status: 503, body: 'Service Unavailable' }]);
    const manual = [];
    for (const token of ['missing', 'valid']) {
      const response = await fetch(`${base}/u/${token}`, { method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: '' });
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.match(response.headers.get('content-security-policy'), /form-action 'self'/);
      assert.equal(response.headers.get('location'), null);
      assert.equal(response.headers.get('refresh'), null);
      const html = await response.text();
      assert.match(html, /<h1>Descadastro não confirmado<\/h1>/);
      assert.match(html, /<form method="post"><button type="submit">Tentar novamente<\/button><\/form>/);
      assert.doesNotMatch(html, /missing|valid|<script|http-equiv|href=|src=|action=|onsubmit/i);
      manual.push(html);
    }
    assert.equal(manual[0], manual[1]);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("receiver requires explicit bounded deadlines", () => {
  for (const value of [undefined, {}, { headersTimeoutMs: 0, bodyTimeoutMs: 10 }, { headersTimeoutMs: 10, bodyTimeoutMs: -1 }, { headersTimeoutMs: 10.5, bodyTimeoutMs: 10 }, { headersTimeoutMs: 2147483647, bodyTimeoutMs: 1 }, { headersTimeoutMs: "10", bodyTimeoutMs: 10 }]) {
    assert.throws(() => createIntakeServer(value));
  }
});

test("a slow or aborted body is never accepted and does not block another request", async () => {
  const server = createIntakeServer({ headersTimeoutMs: 500, bodyTimeoutMs: 100 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  const slow = createConnection({ port, host: "127.0.0.1" });
  let response = "";
  slow.setEncoding("utf8");
  slow.on("data", (chunk) => { response += chunk; });
  slow.setTimeout(2000, () => slow.destroy());
  try {
    await once(slow, "connect");
    slow.write("POST /u/synthetic/one-click HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-www-form-urlencoded\r\nContent-Length: 16000\r\n\r\nL");
    const concurrent = await fetch(`http://127.0.0.1:${port}/u/other/one-click`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click" });
    assert.equal(concurrent.status, 503);
    await once(slow, "close");
    assert.match(response, /^HTTP\/1\.1 408 /);
    assert.doesNotMatch(response, /HTTP\/1\.1 2\d\d /);
    const aborted = createConnection({ port, host: "127.0.0.1" });
    await once(aborted, "connect");
    aborted.write("POST /webhooks/ses HTTP/1.1\r\nHost: localhost\r\nContent-Type: text/plain\r\nContent-Length: 400\r\n\r\n{");
    aborted.destroy();
    await once(aborted, "close");
    assert.equal((await fetch(`http://127.0.0.1:${port}/u/other`)).status, 503);
  } finally {
    slow.destroy();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test("incomplete headers are closed by the configured server deadline", async () => {
  const server = createIntakeServer({ headersTimeoutMs: 120, bodyTimeoutMs: 100 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const socket = createConnection({ port: server.address().port, host: "127.0.0.1" });
  let response = "";
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => { response += chunk; });
  socket.setTimeout(2000, () => socket.destroy());
  try {
    await once(socket, "connect");
    socket.write("POST /u/synthetic/one-click HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/x-www-form-urlencoded\r\n");
    await once(socket, "close");
    assert.match(response, /^HTTP\/1\.1 408 /);
    assert.doesNotMatch(response, /HTTP\/1\.1 2\d\d /);
  } finally {
    socket.destroy();
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
