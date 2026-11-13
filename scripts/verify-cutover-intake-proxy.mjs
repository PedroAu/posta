// Local routing drill. Supply the reviewed Caddy binary as the only argument.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createExperimentalIntakeServer } from "../server/intake/receiver.mjs";

const executable = process.argv[2];
if (!executable || !isAbsolute(executable)) throw new Error("Supply an absolute path to Caddy");
const source = new URL("../infra/aws/cutover/Caddyfile", import.meta.url);
const temp = await mkdtemp("/tmp/posta-proxy-");
const environment = { ...process.env, XDG_CONFIG_HOME: temp, XDG_DATA_HOME: temp };
const socket = join(temp, "http.sock");
const token = "a".repeat(64);
let unsubscribes = 0, events = 0, appRequests = 0;
const receiver = createExperimentalIntakeServer({
  headersTimeoutMs: 2000, bodyTimeoutMs: 2000,
  coordinator: {
    async submitUnsubscribe(value) { assert.equal(value, token); unsubscribes++; },
    async submitSns() { events++; },
  },
});
const app = createServer((_req, res) => { appRequests++; res.writeHead(200); res.end("fixture app"); });
const portProbe = createServer();
async function close(server) {
  if (server.listening) {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
let caddy, stopped, logs = "";
try {
  await Promise.all([once(receiver.listen(socket), "listening"), once(app.listen(0, "127.0.0.1"), "listening"),
    once(portProbe.listen(0, "127.0.0.1"), "listening")]);
  const proxyPort = portProbe.address().port;
  await close(portProbe);
  const origin = "http://127.0.0.1:" + proxyPort;
  const file = join(temp, "Caddyfile");
  const production = await readFile(source, "utf8");
  execFileSync(executable, ["adapt", "--adapter", "caddyfile", "--config", fileURLToPath(source)], { env: environment, stdio: "pipe" });
  const fixture = production.replace("{\n", "{\n\tadmin off\n\tpersist_config off\n")
    .replace("posta.rhcursos.com.br {", origin + " {\n\tbind 127.0.0.1")
    .replace("unix//run/posta-public-intake/http.sock", "unix/" + socket)
    .replace("app:4311", "127.0.0.1:" + app.address().port);
  assert.ok(fixture.includes("bind 127.0.0.1") && fixture.includes("unix/" + socket));
  await writeFile(file, fixture);
  caddy = spawn(executable, ["run", "--adapter", "caddyfile", "--config", file], { cwd: temp, env: environment, stdio: ["ignore", "pipe", "pipe"] });
  stopped = once(caddy, "close");
  for (const pipe of [caddy.stdout, caddy.stderr]) pipe.on("data", data => { logs += data.toString(); });
  async function request(path, options) {
    const res = await fetch(origin + path, { ...options, signal: AbortSignal.timeout(2000) });
    return { status: res.status, body: await res.text(), headers: res.headers };
  }
  const deadline = Date.now() + 5000;
  while (true) {
    try { const response = await request("/api/health"); assert.equal(response.status, 200); assert.equal(response.body, "fixture app"); break; }
    catch (err) { if (caddy.exitCode !== null || Date.now() >= deadline) throw err; await delay(50); }
  }
  const baseline = appRequests;
  const post = (body, type) => ({ method: "POST", body, headers: { "content-type": type } });
  assert.equal((await request("/u/" + token)).status, 503);
  assert.equal((await request("/u/" + token, post("", "application/x-www-form-urlencoded"))).status, 503);
  assert.equal((await request("/U/" + token + "/one-click/", post("List-Unsubscribe=One-Click", "application/x-www-form-urlencoded"))).status, 503);
  assert.equal((await request("/webhooks/ses", post('{"Type":"Notification"}', "text/plain"))).status, 503);
  assert.equal(unsubscribes, 2);
  assert.equal(events, 1);
  await close(receiver);
  for (const path of ["/u/" + token, "/webhooks/ses"]) {
    const result = await request(path, { method: "POST", headers: { referer: origin + "/u/" + token } });
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.equal(result.headers.get("referrer-policy"), "no-referrer");
  }
  assert.equal(appRequests, baseline);
  assert.equal((await request("/api/health")).body, "fixture app");
  caddy.kill("SIGTERM");
  await stopped;
  assert.ok(logs.length > 0);
  assert.equal(logs.includes(token), false);
  console.log("Public routes used the Unix socket. Receiver outage returned 503. App received only its own requests. Marker absent from proxy logs.");
} finally {
  if (caddy && caddy.exitCode === null && caddy.signalCode === null) caddy.kill("SIGKILL");
  if (stopped) await stopped;
  await Promise.all([receiver, app, portProbe].map(close));
  await rm(temp, { recursive: true, force: true });
}
