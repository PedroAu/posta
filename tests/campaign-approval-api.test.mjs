import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./helpers/app-fixture.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";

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
