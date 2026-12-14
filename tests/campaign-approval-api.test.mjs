import test from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer } from "node:net";
import { createApp } from "./helpers/app-fixture.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { run as cli } from "../scripts/campaign-approval-cli.mjs";

test("API exige sessão, isola tenant e persiste revisão e aprovação sem provedor", async () => {
  const instance = createApp({ dbPath: ":memory:", env: { NODE_ENV: "test", SEND_ENABLED: "false", APP_URL: "http://localhost:4311" } });
  instance.store.db.exec(APPROVAL_SCHEMA_SQL);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, method = "GET", body, cookie) {
    const response = await fetch(base + path, { method, headers: { "X-Posta-Request": "1", ...(body ? { "Content-Type": "application/json" } : {}), ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0] };
  }
  try {
    const register = (email) => request("/api/auth/register", "POST", { name: "Operador", company: "Empresa", email, password: "senha-segura-12345" });
    const a = await register("a@example.invalid"), b = await register("b@example.invalid");
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    await request("/api/settings", "PUT", { company: "Empresa", address: "Rua Exemplo 123", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid" }, a.cookie);
    await request("/api/contacts", "POST", { name: "Contato", email: "contato@example.invalid", tag: "Cursos", consent: true }, a.cookie);
    const campaign = await request("/api/campaigns", "POST", { name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] }, a.cookie);
    assert.equal(campaign.status, 201);
    const path = `/api/campaigns/${campaign.body.id}/revisions`;
    const params = { purpose: "Curso", windowStart: "2026-11-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z" };
    assert.equal((await request(path, "POST", params)).status, 401);
    assert.equal((await request(path, "POST", params, a.cookie + "; " + b.cookie)).status, 401);
    const duplicate = await fetch(base + path, {method: "POST",
      headers: {"X-Posta-Request": "1", "Content-Type": "application/json", Cookie: a.cookie},
      body: '{"purpose":"Outra",' + JSON.stringify(params).slice(1)});
    assert.equal(duplicate.status, 400);
    assert.equal(instance.store.db.prepare("SELECT COUNT(*) AS n FROM campaign_revisions").get().n, 0);
    const revision = await request(path, "POST", params, a.cookie);
    assert.equal(revision.status, 201);
    assert.equal((await request(`${path}/${revision.body.id}`, "GET", undefined, b.cookie)).status, 404);
    assert.equal((await request(`${path}/${revision.body.id}/approve`, "POST", {}, a.cookie)).status, 200);
    const inspection = await request(`${path}/${revision.body.id}`, "GET", undefined, a.cookie);
    assert.equal(inspection.body.current, true);
    assert.deepEqual(inspection.body.footer, { company: "Empresa", address: "Rua Exemplo 123" });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    instance.store.db.close();
  }
});

test("CLI percorre revisão, inspeção, aprovação e histórico isolado na API real", async () => {
  const reservation = createNetServer();
  await new Promise(resolve => reservation.listen(0, "127.0.0.1", resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const base = `http://127.0.0.1:${port}`;
  const instance = createApp({dbPath: ":memory:", env: {NODE_ENV: "test", SEND_ENABLED: "false", APP_URL: base}});
  instance.store.db.exec(APPROVAL_SCHEMA_SQL);
  const server = instance.app.listen(port, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const request = async (path, method, body, cookie) => {
    const response = await fetch(base + path, {
      method, headers: {origin: base, ...(body ? {"content-type": "application/json"} : {}), ...(cookie ? {cookie} : {})},
      ...(body ? {body: JSON.stringify(body)} : {}),
    });
    return {status: response.status, body: await response.json(), cookie: response.headers.get("set-cookie")?.split(";")[0]};
  };
  try {
    const register = email => request("/api/auth/register", "POST", {name: "Operador", company: "Empresa", email, password: "senha-segura-12345"});
    const a = await register("reviewer-a@example.invalid");
    const b = await register("reviewer-b@example.invalid");
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    const sessionA = a.cookie.split("=")[1];
    const sessionB = b.cookie.split("=")[1];
    assert.equal((await request("/api/settings", "PUT", {company: "Empresa", address: "Rua Exemplo 123", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid"}, a.cookie)).status, 200);
    assert.equal((await request("/api/contacts", "POST", {name: "Contato", email: "contato@example.invalid", tag: "Cursos", consent: true}, a.cookie)).status, 201);
    const campaign = await request("/api/campaigns", "POST", {name: "Curso", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{id: "b1", type: "text", content: "Olá", url: "", color: "#45354d"}]}, a.cookie);
    assert.equal(campaign.status, 201);
    const campaignId = campaign.body.id;
    const input = {session: sessionA, purpose: "Curso", windowStart: "2026-11-01T00:00:00Z", windowEnd: "2099-01-01T00:00:00Z"};
    const first = await cli(["review", base, campaignId], input);
    assert.match(first.id, /^[a-f0-9-]{36}$/);
    assert.deepEqual(first.counts, {requested: 1, eligible: 1, excluded: 0});
    const before = await cli(["inspect", base, campaignId, first.id], {session: sessionA});
    assert.equal(before.id, first.id);
    assert.equal(before.versionHash, first.versionHash);
    assert.equal(before.audienceHash, first.audienceHash);
    assert.deepEqual(before.counts, first.counts);
    assert.equal(before.current, true);
    assert.equal(before.approval, null);
    assert.doesNotMatch(JSON.stringify(before), /contato@example\.invalid/);
    await assert.rejects(cli(["inspect", base, campaignId, first.id], {session: sessionB}), /HTTP 404/);
    const approved = await cli(["approve", base, campaignId, first.id], {session: sessionA});
    assert.equal(approved.revision, first.id);
    assert.equal(approved.idempotent, false);
    const approvedInspection = await cli(["inspect", base, campaignId, first.id], {session: sessionA});
    assert.equal(approvedInspection.approval.id, approved.id);
    assert.equal(approvedInspection.current, true);
    const second = await cli(["review", base, campaignId], input);
    assert.notEqual(second.id, first.id);
    const old = await cli(["inspect", base, campaignId, first.id], {session: sessionA});
    const latest = await cli(["inspect", base, campaignId, second.id], {session: sessionA});
    assert.equal(old.current, false);
    assert.equal(old.invalidationReason, "new_revision");
    assert.ok(old.invalidatedAt);
    assert.equal(old.approval.id, approved.id);
    assert.equal(old.approval.invalidation_reason, "new_revision");
    assert.ok(old.approval.invalidated_at);
    assert.equal(latest.current, true);
    assert.equal(latest.approval, null);
    assert.deepEqual(latest.counts, first.counts);
    assert.equal(latest.versionHash, first.versionHash);
    assert.equal(latest.audienceHash, first.audienceHash);
    assert.equal(instance.store.db.prepare("SELECT count(*) AS n FROM campaign_revisions WHERE campaign=?").get(campaignId).n, 2);
    assert.equal(instance.store.db.prepare("SELECT count(*) AS n FROM campaign_approvals WHERE campaign=?").get(campaignId).n, 1);
    await assert.rejects(cli(["inspect", base, campaignId, second.id], {session: sessionB}), /HTTP 404/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    instance.store.db.close();
  }
});
