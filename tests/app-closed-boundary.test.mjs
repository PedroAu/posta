import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Socket } from "node:net";
import { spawnSync } from "node:child_process";
import { createApp } from "../server/app.mjs";
import { createEmailProvider } from "../server/provider.mjs";
import { createStore } from "../server/db.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { DatabaseSync } from "node:sqlite";

const env = {
  NODE_ENV: "test", REGISTRATION_ENABLED: "true", DEMO_ENABLED: "false",
  EMAIL_PROVIDER: "smtp", SEND_ENABLED: "true", TEST_SEND_ENABLED: "true",
  APP_URL: "https://posta.example.com", VERIFIED_SENDER_EMAIL: "owner@example.invalid",
  SMTP_HOST: "nonexistent.example.invalid", SMTP_USER: "fixture", SMTP_PASSWORD: "fixture",
};

test("app real rejeita injeções e getters antes de acessar arquivo ou chamar callback", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-app-boundary-"));
  let invoked = 0;
  const injected = { sendMail() { invoked++; } };
  try {
    for (const [key, value] of [["transport", injected], ["sesClient", injected], ["snsClient", injected], ["verifySns", () => { invoked++; }], ["guard", () => { invoked++; }], ["provider", { transport: injected }]]) {
      assert.throws(() => createApp({ dbPath: join(dir, "must-not-exist.sqlite"), env, [key]: value }), /não reconhecida/);
    }
    assert.throws(() => createApp({ dbPath: join(dir, "must-not-exist.sqlite"), env: { ...env, TRANSPORT: injected } }), /inválido/);
    const getter = { dbPath: join(dir, "must-not-exist.sqlite") };
    Object.defineProperty(getter, "transport", { enumerable: true, get() { invoked++; return injected; } });
    assert.throws(() => createApp(getter), /inválidas/);
    const optionProxy = new Proxy({}, { getPrototypeOf() { invoked++; throw new Error("unexpected"); } });
    const envProxy = new Proxy({}, { ownKeys() { invoked++; throw new Error("unexpected"); } });
    assert.throws(() => createApp(optionProxy), /inválidas/);
    assert.throws(() => createApp({ dbPath: join(dir, "must-not-exist.sqlite"), env: envProxy }), /inválidas/);
    assert.deepEqual(readdirSync(dir), []);
    assert.equal(invoked, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bootstrap de produção falha antes de criar ou modificar banco e não aceita override de ambiente", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-production-bootstrap-"));
  const missing = join(dir, "missing.sqlite");
  const existing = join(dir, "existing.sqlite");
  const bytes = Buffer.from("fixture deliberately not sqlite");
  writeFileSync(existing, bytes);
  try {
    for (const path of [missing, existing]) {
      assert.throws(() => createApp({ dbPath: path, env: { ...env, NODE_ENV: "production", SEND_ENABLED: "true", TEST_SEND_ENABLED: "true" } }), /Bootstrap de produção indisponível/);
    }
    assert.deepEqual(readdirSync(dir), ["existing.sqlite"]);
    assert.deepEqual(readFileSync(existing), bytes);
    const source = `import {createApp} from './server/app.mjs'; try { createApp({dbPath:process.argv[1],env:{NODE_ENV:'test'}}); process.exitCode=2; } catch { process.exitCode=0; }`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", source, missing], { cwd: process.cwd(), env: { ...process.env, NODE_ENV: "production" }, encoding: "utf8" });
    assert.equal(child.status, 0);
    assert.deepEqual(readdirSync(dir), ["existing.sqlite"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("bootstrap de produção bloqueia também schema 0004 válido sem alterar bytes ou ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-production-valid-schema-"));
  const path = join(dir, "fixture.sqlite");
  const store = createStore(path);
  try {
    applyUp({ db: store.db, databasePath: path, migrations: (await loadMigrations()).filter((m) => m.id <= "0004"), backupDirectory: join(dir, "backup"), env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" } });
  } finally { store.db.close(); }
  try {
    const before = readFileSync(path);
    assert.throws(() => createApp({ dbPath: path, env: { ...env, NODE_ENV: "production" } }), /Bootstrap de produção indisponível/);
    assert.deepEqual(readFileSync(path), before);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
      assert.deepEqual(db.prepare("SELECT id FROM schema_migrations ORDER BY id").all().map((row) => row.id), ["0001", "0002", "0003", "0004"]);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM maintenance_operations").get().n, 0);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const mode of ["smtp", "ses"]) {
test(`app real ${mode} mantém simulação e recusa envios mesmo com gates ligados`, async () => {
  const configuration = { ...env, EMAIL_PROVIDER: mode, SES_OWNER_EMAIL: "owner@example.invalid" };
  const originalConnect = Socket.prototype.connect;
  let externalAttempts = 0;
  Socket.prototype.connect = function guardedConnect(...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const host = first && typeof first === "object" ? (first.host || first.hostname) : args[1];
    if (!["127.0.0.1", "::1"].includes(host)) { externalAttempts++; throw new Error("Rede externa bloqueada na fixture."); }
    return originalConnect.apply(this, args);
  };
  const instance = createApp({ dbPath: ":memory:", env: configuration });
  assert.equal(instance.emailProvider, undefined);
  assert.equal(createEmailProvider(configuration).send, undefined);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  async function request(path, method = "GET", body, session = cookie) {
    const response = await fetch(base + path, { method, headers: { "X-Posta-Request": "1", ...(session ? { Cookie: session } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(3000) });
    return { response, data: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  try {
    const anonymous = await request("/api/campaigns/nonexistent/send", "POST", { confirmName: "x" }, "");
    assert.equal(anonymous.response.status, 401);
    const registered = await request("/api/auth/register", "POST", { name: "Pessoa", company: "Empresa", email: "owner@example.invalid", password: "senha-sintetica-longa-123" }, "");
    assert.equal(registered.response.status, 201);
    cookie = registered.cookie;
    const initial = await request("/api/state");
    assert.equal(initial.data.provider.ready, false);
    assert.equal(initial.data.provider.testReady, false);
    await request("/api/settings", "PUT", { ...initial.data.settings, address: "Rua teste, 1" });
    const contact = await request("/api/contacts", "POST", { name: "Pessoa", email: "person@example.invalid", tag: "Cursos", consent: true });
    assert.equal(contact.response.status, 201);
    const campaign = await request("/api/campaigns", "POST", { name: "Campanha sintética", subject: "Assunto", senderName: "Empresa", senderEmail: "owner@example.invalid", replyTo: "owner@example.invalid", segment: "Cursos", blocks: [{ id: "title", type: "heading", content: "Olá" }] });
    assert.equal(campaign.response.status, 201);
    const id = campaign.data.id;
    assert.equal((await request(`/api/campaigns/${id}/send`, "POST", { confirmName: "Campanha sintética" })).response.status, 503);
    assert.equal((await request(`/api/campaigns/${id}/send-test`, "POST", { confirmName: "Campanha sintética", email: "owner@example.invalid" })).response.status, 503);
    assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
    assert.equal((await request(`/api/campaigns/${id}/simulate`, "POST", {})).response.status, 200);
    await instance.tick();
    assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE status='simulated'").get().n, 1);
    const tenant = initial.data.user.tenant;
    const blockedCampaign = instance.store.save(tenant, "campaigns", { ...campaign.data, name: "Fila prévia sintética", status: "queued", sendMode: mode }, "synthetic-pending-campaign");
    instance.store.db.prepare("INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("synthetic-pending-job", tenant, blockedCampaign.id, contact.data.id, contact.data.email, "queued", mode, "html", "subject", JSON.stringify({ address: env.VERIFIED_SENDER_EMAIL }), "owner@example.invalid", "synthetic-pending-token", null, null, new Date().toISOString());
    await instance.tick();
    assert.equal(instance.store.db.prepare("SELECT status FROM jobs WHERE id='synthetic-pending-job'").get().status, "queued");
    assert.equal(instance.store.get(tenant, "campaigns", blockedCampaign.id).status, "paused");
    assert.equal(externalAttempts, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    instance.store.db.close();
    Socket.prototype.connect = originalConnect;
  }
});
}

test("bootstrap runtime não compõe adaptador de envio nem importa harness de testes", () => {
  const files = [];
  function walk(dir) {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) walk(path);
      else if (item.name.endsWith(".mjs")) files.push(path);
    }
  }
  walk("server");
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, /tests\/helpers/, file);
    if (file !== "server/delivery-core.mjs") assert.doesNotMatch(source, /SendEmailCommand|\.sendMail\s*\(|createTransport\s*\(|delivery-core/, file);
  }
});
