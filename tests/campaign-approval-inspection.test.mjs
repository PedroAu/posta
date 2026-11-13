import test from "node:test";
import assert from "node:assert/strict";
import { queueFixture } from "./helpers/queue-fixture.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";

const contract = test;

async function fixture(t) {
  const f = await queueFixture({ count: 3, env: { SEND_ENABLED: "false" } });
  t.after(() => f.close());
  f.store.db.exec(APPROVAL_SCHEMA_SQL);
  const settings = JSON.parse(f.store.db.prepare("SELECT settings FROM tenants WHERE id=?").get(f.tenant).settings);
  settings.internalSecret = "synthetic-secret-must-not-escape";
  f.store.db.prepare("UPDATE tenants SET settings=? WHERE id=?").run(JSON.stringify(settings), f.tenant);
  f.store.db.prepare("UPDATE contacts SET status='unsubscribed' WHERE id=?").run(f.contacts[2].id);
  const path = `/api/campaigns/${f.campaign.id}/revisions`;
  const result = await f.request(path, "POST", {
    purpose: "Revisão sintética",
    windowStart: "2020-01-01T00:00:00Z",
    windowEnd: "2099-01-01T00:00:00Z",
  });
  assert.equal(result.status, 201);
  return { ...f, path: `${path}/${result.data.id}` };
}

contract("inspeção retorna conteúdo congelado mesmo após alteração do draft", async (t) => {
  const f = await fixture(t);
  const original = f.current();
  f.store.save(f.tenant, "campaigns", { ...original, subject: "Assunto alterado" }, original.id);
  const response = await fetch(`${f.base}${f.path}`, { headers: { Cookie: f.cookie } });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") || "", /no-store/i);
  const body = await response.json();
  assert.equal(body.content.subject, original.subject);
  assert.equal(body.content.senderEmail, original.senderEmail);
  assert.equal(body.content.replyTo, original.replyTo);
  assert.equal(body.current, false);
  assert.ok(body.invalidationReason);
  assert.equal(body.audience, undefined, "listas não devem ser devolvidas no resumo");
  assert.equal(body.content.audienceEmails, undefined);
  assert.equal(body.settings, undefined);
  assert.equal(JSON.stringify(body).includes("synthetic-secret-must-not-escape"), false);
});

contract("público congelado é paginado por grupo e só acessível ao tenant autorizado", async (t) => {
  const f = await fixture(t);
  const otherCookie = await f.register("other@example.invalid");
  const first = await f.request(`${f.path}/audience?group=requested&offset=0&limit=2`);
  assert.equal(first.status, 200);
  assert.equal(first.data.group, "requested");
  assert.equal(first.data.total, 3);
  assert.equal(first.data.items.length, 2);
  const second = await f.request(`${f.path}/audience?group=requested&offset=2&limit=2`);
  assert.equal(second.status, 200);
  assert.equal(second.data.items.length, 1);
  assert.equal(new Set([...first.data.items, ...second.data.items]).size, 3);
  const eligible = await f.request(`${f.path}/audience?group=eligible&offset=0&limit=2`);
  assert.equal(eligible.data.total, 2);
  const excluded = await f.request(`${f.path}/audience?group=excluded&offset=0&limit=2`);
  assert.equal(excluded.data.total, 1);
  assert.equal(excluded.data.items[0], f.contacts[2].email);
  assert.equal((await f.request(`${f.path}/audience?group=requested&offset=0&limit=2`, "GET", undefined, otherCookie)).status, 404);
  const unauthenticated = await fetch(`${f.base}${f.path}/audience?group=requested&offset=0&limit=2`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await f.request(`${f.path}/audience?group=all&offset=0&limit=2`)).status, 400);
  assert.equal((await f.request(`${f.path}/audience?group=requested&offset=-1&limit=2`)).status, 400);
  assert.equal((await f.request(`${f.path}/audience?group=requested&offset=0&limit=1000000`)).status, 400);
  assert.equal((await f.request(`${f.path}/audience?group=requested&offset=1.5&limit=2`)).status, 400);
  const page = await fetch(`${f.base}${f.path}/audience?group=eligible`, { headers: { Cookie: f.cookie } });
  assert.match(page.headers.get("cache-control") || "", /no-store/i);
  assert.equal((await page.text()).includes("synthetic-secret-must-not-escape"), false);
});
