import test from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { createApp } from "./helpers/app-fixture.mjs";
import { activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";

async function listen(instance) {
  const server = instance.app.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

async function waitFor(predicate) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("condição não alcançada");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("corpo JSON incompleto abortado não deixa lease e manutenção bloqueia ingresso subsequente", async () => {
  const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test" } });
  const server = await listen(instance);
  let socket;
  try {
    socket = connect(server.address().port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(maintenanceStatus(instance.store.db).leases, 0);
    socket.destroy();
    assert.equal(activateMaintenance(instance.store.db, "fixture").drained, true);
    const result = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
    assert.equal(result.status, 503);
    assert.equal(maintenanceStatus(instance.store.db).drained, true);
  } finally {
    socket?.destroy();
    await new Promise((resolve) => server.close(resolve));
    instance.store.db.close();
  }
});

test("corpos text e form incompletos não deixam leases após desconexão", async () => {
  const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test" } });
  const server = await listen(instance);
  try {
    for (const [path, type] of [["/webhooks/ses", "text/plain"], ["/u/token/one-click", "application/x-www-form-urlencoded"]]) {
      const socket = connect(server.address().port, "127.0.0.1");
      await once(socket, "connect");
      socket.write(`POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: ${type}\r\nContent-Length: 100\r\n\r\na`);
      await new Promise((resolve) => setTimeout(resolve, 25));
      assert.equal(maintenanceStatus(instance.store.db).leases, 0);
      socket.destroy();
    }
    assert.equal(activateMaintenance(instance.store.db, "fixture").drained, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    instance.store.db.close();
  }
});

test("manutenção ativada durante parsing impede handler após corpo completo", async () => {
  const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test" } });
  const server = await listen(instance);
  let socket;
  try {
    socket = connect(server.address().port, "127.0.0.1");
    await once(socket, "connect");
    socket.write("POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: 7\r\n\r\n{");
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(activateMaintenance(instance.store.db, "fixture").drained, true);
    const response = once(socket, "data");
    socket.write('"x":1}');
    const [chunk] = await response;
    assert.match(chunk.toString(), /HTTP\/1\.1 503/);
    assert.equal(maintenanceStatus(instance.store.db).drained, true);
  } finally {
    socket?.destroy();
    await new Promise((resolve) => server.close(resolve));
    instance.store.db.close();
  }
});

test("socket fechado mantém lease enquanto handler assíncrono trabalha e libera após concluir", async () => {
  let enter, complete;
  const entered = new Promise((resolve) => { enter = resolve; });
  const blocked = new Promise((resolve) => { complete = resolve; });
  const instance = createApp({
    dbPath: ":memory:",
    env: { NODE_ENV: "test", SES_SNS_TOPIC_ARN: "synthetic" },
    verifySns: async () => { enter(); await blocked; },
  });
  const server = await listen(instance);
  let req;
  try {
    const payload = JSON.stringify({ Type: "SubscriptionConfirmation", TopicArn: "fixture", Token: "synthetic" });
    req = httpRequest({ host: "127.0.0.1", port: server.address().port, path: "/webhooks/ses", method: "POST", headers: { "content-type": "text/plain", "content-length": Buffer.byteLength(payload) } });
    req.on("error", () => {});
    req.end(payload);
    await entered;
    req.destroy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(activateMaintenance(instance.store.db, "fixture").drained, false);
    assert.equal(maintenanceStatus(instance.store.db).leases, 1);
    complete();
    await waitFor(() => maintenanceStatus(instance.store.db).leases === 0);
    assert.equal(maintenanceStatus(instance.store.db).drained, true);
    assert.ok(instance.store.db.prepare("SELECT 1 FROM meta WHERE key='sns_pending_confirmation'").get());
  } finally {
    complete();
    req?.destroy();
    await new Promise((resolve) => server.close(resolve));
    instance.store.db.close();
  }
});
