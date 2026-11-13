import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "./helpers/app-fixture.mjs";
import { renderEmail, safeUrl, checkCampaign } from "../server/domain.mjs";
import { createStore } from "../server/db.mjs";
import { recordSesEvent, InvalidSnsMessageError } from "../server/ses-events.mjs";
import { createSyntheticProvider as createEmailProvider } from "./helpers/synthetic-provider.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "../server/migrations/0006-schedule-operation-reconciliation.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/campaign-schedule-schema.mjs";
import { SNS_IDENTITY_SCHEMA_SQL } from "../server/migrations/0003-sns-event-identity.mjs";
import { grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function setup(extra = {}) {
  const instance = createApp({
    dbPath: ":memory:",
    env: {
      DEMO_ENABLED: "true",
      SEND_ENABLED: "false",
      APP_URL: "http://localhost:4311",
      NODE_ENV: "test",
      ...extra.env,
    },
    transport: extra.transport,
    sesClient: extra.sesClient,
    snsClient: extra.snsClient,
    verifySns: extra.verifySns,
  });
  instance.store.db.exec(APPROVAL_SCHEMA_SQL + SNS_IDENTITY_SCHEMA_SQL);
  const server = instance.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (
    path,
    { method = "GET", body, cookie = "", headers = {} } = {},
  ) => {
    const response = await fetch(base + path, {
      method,
      headers: {
        "X-Posta-Request": "1",
        ...(extra.closeConnections ? { Connection: "close" } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    return {
      status: response.status,
      data,
      cookie: response.headers.get("set-cookie")?.split(";")[0],
      headers: response.headers,
    };
  };
  const demo = async () => {
    const res = await request("/api/auth/demo", { method: "POST", body: {} });
    return res.cookie;
  };
  const register = async (email = "owner@example.com") => {
    const res = await request("/api/auth/register", {
      method: "POST",
      body: {
        name: "Ana Silva",
        company: "Minha empresa",
        email,
        password: "uma-senha-longa-123",
      },
    });
    return res.cookie;
  };
  return {
    ...instance,
    base,
    request,
    demo,
    register,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      instance.store.db.close();
    },
  };
}
const validCampaign = {
  name: "Campanha de teste",
  subject: "Novidades",
  preheader: "Conheça",
  senderName: "Empresa",
  senderEmail: "owner@example.com",
  replyTo: "owner@example.com",
  segment: "",
  blocks: [
    {
      id: "heading",
      type: "heading",
      content: "Olá, {{nome}}",
      url: "",
      color: "#45354d",
    },
    {
      id: "button",
      type: "button",
      content: "Abrir",
      url: "https://example.com",
      color: "#45354d",
    },
  ],
};
async function approveCampaign(s, cookie, campaign) {
  const state = await s.request('/api/state', { cookie });
  grantFixtureConsent({ ...s, tenant: state.data.user.tenant }, 'marketing');
  const url = `/api/campaigns/${campaign.id}/revisions`;
  const review = await s.request(url, { method: "POST", cookie, body: {
    purpose: "marketing",
    windowStart: "2020-01-01T00:00:00Z",
    windowEnd: "2099-01-01T00:00:00Z",
  } });
  assert.equal(review.status, 201, JSON.stringify(review.data));
  const approval = await s.request(`${url}/${review.data.id}/approve`, { method: "POST", cookie, body: {} });
  assert.equal(approval.status, 200, JSON.stringify(approval.data));
}
async function ready(s, cookie) {
  await s.request("/api/settings", {
    method: "PUT",
    cookie,
    body: {
      company: "Empresa",
      address: "Rua Exemplo 100",
      senderName: "Empresa",
      senderEmail: "owner@example.com",
      replyTo: "owner@example.com",
    },
  });
  await s.request("/api/contacts", {
    method: "POST",
    cookie,
    body: {
      name: "Destinatário",
      email: "dest@example.com",
      tag: "Newsletter",
      consent: true,
    },
  });
  return (
    await s.request("/api/campaigns", {
      method: "POST",
      cookie,
      body: validCampaign,
    })
  ).data;
}

test("API requires authentication and blocks foreign-origin mutations", async () => {
  const s = await setup();
  try {
    assert.equal((await s.request("/api/state")).status, 401);
    const cookie = await s.demo();
    assert.equal(
      (
        await s.request("/api/segments", {
          method: "POST",
          cookie,
          body: { name: "test", tag: "test" },
          headers: { Origin: "https://evil.example" },
        })
      ).status,
      403,
    );
  } finally {
    await s.close();
  }
});
test("unsafe API requests require a trusted Origin or non-simple client header", async () => {
  const s = await setup();
  try {
    const cookie = await s.demo();
    const logout = (headers = {}) => fetch(`${s.base}/api/auth/logout`, { method: "POST", headers: { Cookie: cookie, ...headers } });
    assert.equal((await logout()).status, 403);
    assert.equal((await logout({ Origin: "https://evil.example", "X-Posta-Request": "1" })).status, 403);
    assert.equal((await logout({ Origin: "null", "X-Posta-Request": "1" })).status, 403);
    assert.equal((await logout({ Origin: "https://posta.example.com/path" })).status, 403);
    assert.equal((await s.request("/api/session", { cookie })).data.user !== null, true);
    const preflight = await fetch(`${s.base}/api/auth/logout`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "x-posta-request" } });
    assert.equal(preflight.headers.get("access-control-allow-origin"), null);
    assert.equal((await logout({ "X-Posta-Request": "1" })).status, 200);
    assert.equal((await s.request("/api/session", { cookie })).data.user, null);
    const secondCookie = await s.demo();
    const trusted = await fetch(`${s.base}/api/auth/logout`, { method: "POST", headers: { Cookie: secondCookie, Origin: "http://localhost:4311" } });
    assert.equal(trusted.status, 200);
    assert.equal((await s.request("/api/session", { cookie: secondCookie })).data.user, null);
  } finally {
    await s.close();
  }
});
test("settings reject an email as postal address and preserve the previous settings", async () => {
  const s = await setup();
  try {
    const cookie = await s.register();
    const before = (await s.request("/api/state", { cookie })).data.settings;
    const rejected = await s.request("/api/settings", {
      method: "PUT",
      cookie,
      body: { ...before, address: "info@example.com" },
    });
    assert.equal(rejected.status, 400);
    assert.match(rejected.data.error, /endereço físico/);
    assert.deepEqual(
      (await s.request("/api/state", { cookie })).data.settings,
      before,
    );
    const saved = await s.request("/api/settings", {
      method: "PUT",
      cookie,
      body: {
        ...before,
        address: "Rua Exemplo, 100 — São Paulo, SP — 01000-000",
      },
    });
    assert.equal(saved.status, 200);
  } finally {
    await s.close();
  }
});
test("campaign review blocks a legacy email-only postal address", () => {
  const contacts = [{ status: "subscribed", consent: true, tag: "" }];
  const provider = { ready: true, sender: validCampaign.senderEmail };
  const blocked = checkCampaign(
    validCampaign,
    contacts,
    { address: "info@example.com" },
    provider,
  );
  assert.equal(blocked.ready, false);
  assert.deepEqual(
    blocked.checks.filter((check) => !check.ok).map((check) => check.label),
    ["Endereço postal da empresa"],
  );
  assert.equal(
    checkCampaign(
      validCampaign,
      contacts,
      { address: "Rua Exemplo, 100 — São Paulo, SP" },
      provider,
    ).ready,
    true,
  );
});
test("registration hashes passwords and sessions are HttpOnly; login/logout work", async () => {
  const s = await setup();
  try {
    const result = await s.request("/api/auth/register", {
      method: "POST",
      body: {
        name: "Ana",
        company: "Empresa",
        email: "ana@example.com",
        password: "senha-longa-segura",
      },
    });
    assert.equal(result.status, 201);
    assert.match(result.headers.get("set-cookie"), /HttpOnly/);
    assert.match(result.headers.get("set-cookie"), /SameSite=Strict/);
    assert.notEqual(
      s.store.db.prepare("SELECT password FROM users").get().password,
      "senha-longa-segura",
    );
    assert.equal(
      (
        await s.request("/api/auth/login", {
          method: "POST",
          body: { email: "ana@example.com", password: "incorreta" },
        })
      ).status,
      401,
    );
    await s.request("/api/auth/logout", {
      method: "POST",
      cookie: result.cookie,
      body: {},
    });
    assert.equal(
      (await s.request("/api/state", { cookie: result.cookie })).status,
      401,
    );
    assert.equal(
      (
        await s.request("/api/auth/login", {
          method: "POST",
          body: { email: "ana@example.com", password: "senha-longa-segura" },
        })
      ).status,
      200,
    );
  } finally {
    await s.close();
  }
});
test("organizations cannot read, update, duplicate or delete another tenant campaign", async () => {
  const s = await setup();
  try {
    const a = await s.demo(),
      b = await s.demo();
    const campaign = (
      await s.request("/api/state", { cookie: a })
    ).data.campaigns.find((c) => c.status === "draft");
    for (const [method, path, body] of [
      ["GET", `/api/campaigns/${campaign.id}/preview`, null],
      ["PUT", `/api/campaigns/${campaign.id}`, validCampaign],
      ["DELETE", `/api/campaigns/${campaign.id}`, null],
      ["POST", `/api/campaigns/${campaign.id}/duplicate`, {}],
    ])
      assert.equal(
        (await s.request(path, { method, cookie: b, body })).status,
        404,
      );
    assert.equal(
      (await s.request("/api/state", { cookie: b })).data.contacts.length,
      12,
    );
  } finally {
    await s.close();
  }
});
test("contacts validate email and require consent; duplicate emails are normalized", async () => {
  const s = await setup();
  try {
    const cookie = await s.register();
    assert.equal(
      (
        await s.request("/api/contacts", {
          method: "POST",
          cookie,
          body: { name: "Ana", email: "bad", consent: true },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await s.request("/api/contacts", {
          method: "POST",
          cookie,
          body: { name: "Ana", email: "ana@example.com", consent: false },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await s.request("/api/contacts", {
          method: "POST",
          cookie,
          body: { name: "Ana", email: "ANA@example.com", consent: true },
        })
      ).status,
      201,
    );
    assert.equal(
      (
        await s.request("/api/contacts", {
          method: "POST",
          cookie,
          body: { name: "Ana", email: "ana@example.com", consent: true },
        })
      ).status,
      409,
    );
  } finally {
    await s.close();
  }
});
test("CSV supports E-mail and Nome completo and preserves data on missing columns", async () => {
  const s = await setup();
  try {
    const cookie = await s.register();
    const imported = await s.request("/api/contacts/import", {
      method: "POST",
      cookie,
      body: {
        consent: true,
        csv: "Nome completo;E-mail;Grupo\nAna Silva; ANA@EXAMPLE.COM ;Alunos",
      },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.data.imported, 1);
    assert.equal(imported.data.errors.length, 0);
    assert.ok(imported.data.requestId);
    assert.equal(imported.headers.get("x-request-id"), imported.data.requestId);
    const bad = await s.request("/api/contacts/import", {
      method: "POST",
      cookie,
      body: { consent: true, csv: "Nome,Telefone\nAna,123" },
    });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /colunas de nome e email/);
    const state = (await s.request("/api/state", { cookie })).data;
    assert.equal(state.contacts.length, 1);
    assert.equal(state.contacts[0].email, "ana@example.com");
  } finally {
    await s.close();
  }
});

test("CSV imports quoted fields, rejects bad lines, skips duplicates and requires consent", async () => {
  const s = await setup();
  try {
    const cookie = await s.register();
    const result = await s.request("/api/contacts/import", {
      method: "POST",
      cookie,
      body: {
        consent: true,
        csv: 'nome,email,tag\n"Ana, Silva",ana@example.com,Clientes\nAna,ana@example.com,Clientes\nInválido,broken,Clientes',
      },
    });
    assert.equal(result.status, 200);
    assert.equal(result.data.imported, 1);
    assert.equal(result.data.duplicates, 1);
    assert.deepEqual(result.data.errors, [
      { line: 4, message: "Email inválido. Confira o endereço nesta linha." },
    ]);
    assert.equal(
      (
        await s.request("/api/contacts/import", {
          method: "POST",
          cookie,
          body: { csv: "nome,email\nAna,ana@example.com", consent: false },
        })
      ).status,
      400,
    );
  } finally {
    await s.close();
  }
});
test("deletion preserves suppression across import", async () => {
  const s = await setup();
  try {
    const cookie = await s.register();
    const c = (
      await s.request("/api/contacts", {
        method: "POST",
        cookie,
        body: { name: "Ana", email: "ana@example.com", consent: true },
      })
    ).data;
    await s.request(`/api/contacts/${c.id}`, { method: "DELETE", cookie });
    await s.request("/api/contacts/import", {
      method: "POST",
      cookie,
      body: { consent: true, csv: "nome,email\nAna,ana@example.com" },
    });
    const state = (await s.request("/api/state", { cookie })).data;
    assert.equal(state.contacts[0].status, "unsubscribed");
  } finally {
    await s.close();
  }
});
test("simulation uses persistent queue and never invokes SMTP", async () => {
  let called = 0;
  const s = await setup({
    transport: {
      sendMail: async () => {
        called++;
      },
    },
  });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    const res = await s.request(`/api/campaigns/${campaign.id}/simulate`, {
      method: "POST",
      cookie,
      body: {},
    });
    assert.equal(res.data.queued, 1);
    await s.tick();
    assert.equal(called, 0);
    const state = (await s.request("/api/state", { cookie })).data;
    assert.equal(state.campaigns[0].status, "simulated");
    assert.equal(state.inbox[0].status, "simulated");
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/simulate`, {
          method: "POST",
          cookie,
          body: {},
        })
      ).status,
      409,
    );
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}`, {
          method: "PUT",
          cookie,
          body: validCampaign,
        })
      ).status,
      409,
    );
  } finally {
    await s.close();
  }
});
test("campaign queue excludes unsubscribed, unconsented and different tags", async () => {
  const s = await setup();
  try {
    const cookie = await s.demo(),
      state = (await s.request("/api/state", { cookie })).data,
      c = state.campaigns.find((c) => c.status === "draft");
    await s.request(`/api/campaigns/${c.id}`, {
      method: "PUT",
      cookie,
      body: { ...c, segment: "Novos contatos" },
    });
    const r = await s.request(`/api/campaigns/${c.id}/simulate`, {
      method: "POST",
      cookie,
      body: {},
    });
    assert.equal(r.data.queued, 4);
    const unsubscribed = state.contacts.find(
      (c) => c.status === "unsubscribed",
    );
    assert.equal(
      s.store.db
        .prepare("SELECT COUNT(*) AS n FROM jobs WHERE email=?")
        .get(unsubscribed.email).n,
      0,
    );
  } finally {
    await s.close();
  }
});
test("canceling a contact after enqueue suppresses queued mail", async () => {
  const s = await setup();
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    await s.request(`/api/campaigns/${campaign.id}/simulate`, {
      method: "POST",
      cookie,
      body: {},
    });
    const state = (await s.request("/api/state", { cookie })).data;
    await s.request(`/api/contacts/${state.contacts[0].id}`, {
      method: "PATCH",
      cookie,
      body: { status: "unsubscribed" },
    });
    await s.tick();
    assert.equal(
      s.store.db.prepare("SELECT status FROM jobs").get().status,
      "suppressed",
    );
  } finally {
    await s.close();
  }
});
test("preview is independent from campaign state; cross-tenant inbox reads are blocked", async () => {
  const s = await setup();
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie),
      other = await s.demo();
    const res = await s.request(`/api/campaigns/${campaign.id}/test`, {
      method: "POST",
      cookie,
      body: {},
    });
    assert.equal(res.status, 201);
    assert.equal(
      (await s.request(`/api/inbox/${res.data.id}`, { cookie: other })).status,
      404,
    );
    const state = (await s.request("/api/state", { cookie })).data;
    assert.equal(state.campaigns[0].status, "draft");
    assert.equal(state.inbox[0].status, "preview");
  } finally {
    await s.close();
  }
});
test("real sends fail closed without a configured provider", async () => {
  const s = await setup();
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/send`, {
          method: "POST",
          cookie,
          body: { confirmName: campaign.name },
        })
      ).status,
      403,
    );
    assert.equal(
      s.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n,
      0,
    );
  } finally {
    await s.close();
  }
});
test("SMTP adapter records acceptance and signed-recipient cancellation prevents future delivery", async () => {
  let called = 0;
  const s = await setup({
    env: {
      SEND_ENABLED: "true",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "user",
      SMTP_PASSWORD: "secret-for-test",
      VERIFIED_SENDER_EMAIL: "owner@example.com",
      APP_URL: "https://posta.example.com",
    },
    transport: {
      sendMail: async (mail) => {
        called++;
        assert.match(mail.headers["List-Unsubscribe"], /one-click/);
        return { accepted: ["dest@example.com"], messageId: "provider-1" };
      },
    },
  });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    await approveCampaign(s, cookie, campaign);
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/send`, {
          method: "POST",
          cookie,
          body: { confirmName: "wrong" },
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/send`, {
          method: "POST",
          cookie,
          body: { confirmName: campaign.name },
        })
      ).status,
      200,
    );
    await s.tick();
    assert.equal(called, 1);
    const job = s.store.db.prepare("SELECT * FROM jobs").get();
    assert.equal(job.status, "accepted");
    assert.equal(job.provider_id, "provider-1");
    const response = await fetch(`${s.base}/u/${job.token}`, {
      method: "POST",
    });
    assert.equal(response.status, 200);
    assert.equal(
      s.store.db.prepare("SELECT status FROM contacts").get().status,
      "unsubscribed",
    );
  } finally {
    await s.close();
  }
});
test("ambiguous SMTP errors are never automatically retried", async () => {
  let called = 0;
  const s = await setup({
    env: {
      SEND_ENABLED: "true",
      SMTP_HOST: "smtp.example.com",
      SMTP_USER: "user",
      SMTP_PASSWORD: "test-secret",
      VERIFIED_SENDER_EMAIL: "owner@example.com",
      APP_URL: "https://posta.example.com",
    },
    transport: {
      sendMail: async () => {
        called++;
        throw new Error("socket closed");
      },
    },
  });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    await approveCampaign(s, cookie, campaign);
    await s.request(`/api/campaigns/${campaign.id}/send`, {
      method: "POST",
      cookie,
      body: { confirmName: campaign.name },
    });
    await s.tick();
    await s.tick();
    assert.equal(called, 1);
    assert.equal(
      s.store.db.prepare("SELECT status FROM jobs").get().status,
      "failed",
    );
    assert.equal(
      (await s.request("/api/state", { cookie })).data.campaigns[0].status,
      "failed",
    );
  } finally {
    await s.close();
  }
});
test("schedule persists and due campaigns run through the local queue", async () => {
  const s = await setup();
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/schedule`, {
          method: "POST",
          cookie,
          body: { date: new Date(Date.now() - 1000).toISOString() },
        })
      ).status,
      400,
    );
    const schedule = await s.request(`/api/campaigns/${campaign.id}/schedule`, {
      method: "POST",
      cookie,
      body: { date: new Date(Date.now() + 120000).toISOString() },
    });
    assert.equal(schedule.data.status, "scheduled");
    s.store.save(
      schedule.data.tenant ||
        s.store.db.prepare("SELECT id FROM tenants").get().id,
      "campaigns",
      {
        ...schedule.data,
        scheduledAt: new Date(Date.now() - 1000).toISOString(),
      },
      campaign.id,
    );
    await s.tick();
    assert.equal(
      (await s.request("/api/state", { cookie })).data.campaigns[0].status,
      "simulated",
    );
  } finally {
    await s.close();
  }
});
test("local scheduler never converts a real or unknown scheduled intention into a simulation", async () => {
  const s = await setup();
  try {
    const cookie = await s.register(), campaign = await ready(s, cookie);
    const tenant = s.store.db.prepare("SELECT id FROM tenants").get().id;
    for (const mode of ["ses", "smtp", "unknown", null]) {
      s.store.save(tenant, "campaigns", {
        ...campaign, status: "scheduled", scheduledAt: new Date(Date.now() - 1000).toISOString(), sendMode: mode,
      }, campaign.id);
      await s.tick();
      const after = s.store.get(tenant, "campaigns", campaign.id);
      assert.equal(after.status, "scheduled");
      assert.equal(after.sendMode, mode);
      assert.equal(s.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE campaign=?").get(campaign.id).n, 0);
    }
  } finally {
    await s.close();
  }
});
test("automation simulation traces steps without mail", async () => {
  const s = await setup();
  try {
    const cookie = await s.demo(),
      state = (await s.request("/api/state", { cookie })).data;
    const result = await s.request(
      `/api/automations/${state.automations[0].id}/simulate`,
      { method: "POST", cookie, body: {} },
    );
    assert.equal(result.data.trace.length, 4);
    assert.equal(
      s.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n,
      0,
    );
  } finally {
    await s.close();
  }
});
test("renderer escapes HTML, sanitizes URLs, personalizes names and adds unsubscribe footer", () => {
  const html = renderEmail(
    {
      ...validCampaign,
      subject: "test",
      blocks: [
        {
          id: "1",
          type: "heading",
          content: "<script>alert(1)</script> {{nome}}",
          color: "#45354d",
        },
        {
          id: "2",
          type: "button",
          content: "Abrir",
          url: "javascript:alert(1)",
          color: "red;bad",
        },
      ],
    },
    { name: "<img onerror=bad>" },
    { company: "Empresa", address: "Rua 100" },
    "https://example.com/u/token",
  );
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("javascript:"));
  assert.ok(html.includes("&lt;img onerror=bad&gt;"));
  assert.ok(html.includes("Cancelar inscrição"));
  assert.equal(safeUrl("data:text/html,x"), "");
  assert.equal(safeUrl("https://example.com"), "https://example.com/");
});
test("contacts and campaigns persist after the database is closed and reopened", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-test-"));
  let store;
  try {
    const path = join(dir, "posta.sqlite");
    store = createStore(path);
    store.db
      .prepare("INSERT INTO tenants VALUES(?,?,0,?)")
      .run("tenant", "Empresa", "{}");
    store.addContact("tenant", {
      name: "Persistente",
      email: "persist@example.com",
      tag: "Clientes",
      status: "subscribed",
      consent: true,
      source: "Teste",
    });
    const campaign = store.save("tenant", "campaigns", {
      ...validCampaign,
      status: "draft",
    });
    store.db.close();
    store = createStore(path);
    assert.equal(store.contacts("tenant")[0].email, "persist@example.com");
    assert.equal(
      store.get("tenant", "campaigns", campaign.id).subject,
      "Novidades",
    );
  } finally {
    store?.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
test("all suppressed recipients never mark a campaign as sent", async () => {
  const s = await setup();
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    await s.request(`/api/campaigns/${campaign.id}/simulate`, {
      method: "POST",
      cookie,
      body: {},
    });
    const contact = (await s.request("/api/state", { cookie })).data
      .contacts[0];
    await s.request(`/api/contacts/${contact.id}`, {
      method: "PATCH",
      cookie,
      body: { status: "unsubscribed" },
    });
    await s.tick();
    assert.equal(
      (await s.request("/api/state", { cookie })).data.campaigns[0].status,
      "suppressed",
    );
  } finally {
    await s.close();
  }
});

test("real technical test only sends once to the owner while campaigns remain disabled", async () => {
  const aws = fakeAWS({ recipient: "owner@example.com" });
  const s = await setup({
    env: { ...sesEnv, SEND_ENABLED: "false", TEST_SEND_ENABLED: "true" },
    ...aws,
  });
  try {
    const cookie = await s.register();
    await s.request("/api/contacts", {
      method: "POST",
      cookie,
      body: {
        name: "Owner",
        email: "owner@example.com",
        consent: true,
        tag: "Piloto",
      },
    });
    const campaign = (
      await s.request("/api/campaigns", {
        method: "POST",
        cookie,
        body: validCampaign,
      })
    ).data;
    const path = `/api/campaigns/${campaign.id}/send-test`;
    const body = { email: "owner@example.com", confirmName: campaign.name };
    const wrong = await s.request(path, {
      method: "POST",
      cookie,
      body: { ...body, email: "dest@example.com" },
    });
    assert.equal(wrong.status, 400);
    const secondUser = await s.register("other@example.com");
    assert.equal(
      (await s.request(path, { method: "POST", cookie: secondUser, body }))
        .status,
      403,
    );
    const attempts = await Promise.all(
      [1, 2].map(() => s.request(path, { method: "POST", cookie, body })),
    );
    assert.deepEqual(
      attempts.map((attempt) => attempt.status).sort(),
      [201, 409],
    );
    assert.equal(aws.sends, 1);
    const state = (await s.request("/api/state", { cookie })).data;
    assert.equal(state.provider.ready, false);
    assert.equal(state.provider.testReady, true);
    assert.equal(state.campaigns[0].status, "draft");
    assert.equal(state.inbox[0].status, "accepted");
    const job = s.store.db
      .prepare("SELECT * FROM jobs WHERE mode='ses-test'")
      .get();
    assert.match(job.html, /Teste técnico solicitado pelo proprietário/);
    assert.match(job.subject, /^\[TESTE INTERNO\]/);
    assert.equal((await s.request(`/u/${job.token}`)).status, 200);
    const delivery = recordSesEvent(s.store, {
      Type: "Notification", TopicArn: sesEnv.SES_SNS_TOPIC_ARN,
      MessageId: "test-delivery",
      Timestamp: new Date().toISOString(),
      Message: JSON.stringify(feedback("Delivery", "owner@example.com")),
    });
    assert.equal(delivery.processed, 1);
    assert.equal(
      s.store.db
        .prepare("SELECT status FROM job_feedback WHERE job=?")
        .get(job.id).status,
      "delivered",
    );
    const bulk = await s.request(`/api/campaigns/${campaign.id}/send`, {
      method: "POST",
      cookie,
      body: { confirmName: campaign.name },
    });
    assert.equal(bulk.status, 403);
    assert.equal(
      (await s.request(path, { method: "POST", cookie, body })).status,
      409,
    );
    assert.equal(aws.sends, 1);
  } finally {
    await s.close();
  }
});

test("technical test requires explicit enablement, non-suppressed owner and confirmed SNS", async () => {
  for (const flags of [
    { TEST_SEND_ENABLED: "false" },
    { TEST_SEND_ENABLED: "true", pending: true },
    { TEST_SEND_ENABLED: "true", suppressed: true },
  ]) {
    const aws = fakeAWS({
      recipient: "owner@example.com",
      pending: flags.pending,
    });
    const s = await setup({
      env: {
        ...sesEnv,
        SEND_ENABLED: "false",
        TEST_SEND_ENABLED: flags.TEST_SEND_ENABLED,
      },
      ...aws,
    });
    try {
      const cookie = await s.register();
      await s.request("/api/contacts", {
        method: "POST",
        cookie,
        body: { name: "Owner", email: "owner@example.com", consent: true },
      });
      const campaign = (
        await s.request("/api/campaigns", {
          method: "POST",
          cookie,
          body: validCampaign,
        })
      ).data;
      if (flags.suppressed) {
        const owner = s.store.db
          .prepare("SELECT tenant FROM users WHERE email='owner@example.com'")
          .get();
        s.store.suppress(owner.tenant, "owner@example.com");
      }
      const attempt = await s.request(
        `/api/campaigns/${campaign.id}/send-test`,
        {
          method: "POST",
          cookie,
          body: { email: "owner@example.com", confirmName: campaign.name },
        },
      );
      assert.ok([400, 403].includes(attempt.status));
      assert.equal(aws.sends, 0);
      assert.equal(
        s.store.db.prepare("SELECT count(*) AS n FROM jobs").get().n,
        0,
      );
    } finally {
      await s.close();
    }
  }
});

test("provider refuses changing the destination of an internal test", async () => {
  const aws = fakeAWS();
  const provider = createEmailProvider(
    { ...sesEnv, SEND_ENABLED: "false", TEST_SEND_ENABLED: "true" },
    aws,
  );
  await provider.refresh();
  await assert.rejects(
    provider.send({
      mode: "ses-test",
      email: "dest@example.com",
      sender: JSON.stringify({ address: "owner@example.com" }),
    }),
  );
  assert.equal(aws.sends, 0);
});

const sesEnv = {
  EMAIL_PROVIDER: "ses",
  AWS_REGION: "us-east-2",
  SEND_ENABLED: "true",
  APP_URL: "https://posta.example.com",
  SES_OWNER_EMAIL: "owner@example.com",
  SES_IDENTITY: "example.com",
  VERIFIED_SENDER_EMAIL: "owner@example.com",
  SES_CONFIGURATION_SET: "posta-marketing",
  SES_SNS_TOPIC_ARN: "arn:aws:sns:us-east-2:123456789012:posta-ses-events",
  SES_SNS_SUBSCRIPTION_ARN:
    "arn:aws:sns:us-east-2:123456789012:posta-ses-events:subscription-id",
};
function fakeAWS({
  sandbox = false,
  remaining = 200,
  quota = 200,
  failSend = false,
  denied = false,
  pending = false,
  recipient = "dest@example.com",
} = {}) {
  let sends = 0;
  return {
    get sends() {
      return sends;
    },
    sesClient: {
      async send(command) {
        const type = command.constructor.name;
        if (denied)
          throw Object.assign(new Error("sensitive internal information"), {
            name: "AccessDeniedException",
          });
        if (type === "GetAccountCommand")
          return {
            SendingEnabled: true,
            ProductionAccessEnabled: !sandbox,
            SendQuota: {
              Max24HourSend: quota,
              SentLast24Hours: quota - remaining,
              MaxSendRate: 1,
            },
          };
        if (type === "GetEmailIdentityCommand")
          return {
            VerifiedForSendingStatus: true,
            DkimAttributes: {
              Status: "SUCCESS",
              SigningEnabled: true,
              Tokens: ["test-token"],
            },
          };
        if (type === "GetConfigurationSetEventDestinationsCommand")
          return {
            EventDestinations: [
              {
                Enabled: true,
                MatchingEventTypes: ["DELIVERY", "BOUNCE", "COMPLAINT"],
                SnsDestination: { TopicArn: sesEnv.SES_SNS_TOPIC_ARN },
              },
            ],
          };
        if (type === "SendEmailCommand") {
          sends++;
          assert.equal(command.input.FromEmailAddress, "owner@example.com");
          assert.deepEqual(command.input.Destination.ToAddresses, [recipient]);
          assert.match(
            command.input.Content.Simple.Body.Html.Data,
            /Cancelar inscrição/,
          );
          assert.match(
            command.input.Content.Simple.Headers[0].Value,
            /one-click/,
          );
          if (failSend) throw new Error("connection lost after acceptance");
          return { MessageId: `ses-message-${sends}` };
        }
        throw new Error(`Unexpected AWS command ${type}`);
      },
    },
    snsClient: {
      async send() {
        return {
          Attributes: {
            TopicArn: sesEnv.SES_SNS_TOPIC_ARN,
            PendingConfirmation: pending ? "true" : "false",
            Protocol: "https",
            Endpoint: "https://posta.example.com/webhooks/ses",
            RawMessageDelivery: "false",
          },
        };
      },
    },
  };
}

test(
  "15,000 contacts share SES quota across categories without duplicates or suppressed recipients",
  { timeout: 60000 },
  async (t) => {
    const aws = fakeAWS({ quota: 15000, remaining: 15000 });
    // This fixture performs 15,000 synchronous grants between requests in the
    // same process as its HTTP client and server. Do not reuse an idle socket
    // across that artificial event-loop stall; never retry a mutation.
    const s = await setup({ env: sesEnv, ...aws, closeConnections: true });
    try {
      const cookie = await s.register();
      const tenant = s.store.db
        .prepare("SELECT tenant FROM users WHERE email=?")
        .get(sesEnv.SES_OWNER_EMAIL).tenant;
      assert.equal(
        (
          await s.request("/api/settings", {
            method: "PUT",
            cookie,
            body: {
              company: "Synthetic",
              address: "Synthetic address",
              senderName: "Empresa",
              senderEmail: "owner@example.com",
              replyTo: "owner@example.com",
            },
          })
        ).status,
        200,
      );
      const tags = ["Newsletter", "Cursos", "Eventos"];
      const csvs = tags.map(
        (tag, category) =>
          "nome,email,tag\n" +
          Array.from(
            { length: 5000 },
            (_, i) =>
              `Synthetic ${category}-${i},capacity-${category}-${i}@example.invalid,${tag}`,
          ).join("\n"),
      );
      const csv =
        "nome,email,tag\n" +
        csvs.map((part) => part.split("\n").slice(1).join("\n")).join("\n");
      const importStart = performance.now();
      const imported = await s.request("/api/contacts/import", {
        method: "POST",
        cookie,
        body: { csv, consent: true },
      });
      assert.equal(imported.status, 200);
      assert.equal(imported.data.imported, 15000);
      assert.equal(imported.data.duplicates, 0);
      assert.deepEqual(imported.data.errors, []);
      const importMs = Math.round(performance.now() - importStart);
      const oversized = await s.request("/api/contacts/import", {
        method: "POST",
        cookie,
        body: {
          csv: csv + "\nSynthetic overflow,overflow@example.invalid,Eventos",
          consent: true,
        },
      });
      assert.equal(oversized.status, 400);
      assert.match(oversized.data.error, /15\.000 contatos/);
      assert.equal(
        s.store.db
          .prepare("SELECT COUNT(*) AS n FROM contacts WHERE tenant=?")
          .get(tenant).n,
        15000,
      );
      const duplicate = await s.request("/api/contacts/import", {
        method: "POST",
        cookie,
        body: { csv: csvs[0], consent: true },
      });
      assert.equal(duplicate.status, 200);
      assert.equal(duplicate.data.imported, 0);
      assert.equal(duplicate.data.duplicates, 5000);
      for (let category = 0; category < 3; category++) {
        const contact = s.store.db
          .prepare("SELECT id FROM contacts WHERE tenant=? AND email=?")
          .get(tenant, `capacity-${category}-0@example.invalid`);
        assert.equal(
          (
            await s.request(`/api/contacts/${contact.id}`, {
              method: "PATCH",
              cookie,
              body: { status: "unsubscribed" },
            })
          ).status,
          200,
        );
      }
      // A different workspace must never become part of the owner's campaign.
      const foreignCookie = await s.register("foreign@example.com");
      assert.equal(
        (
          await s.request("/api/contacts", {
            method: "POST",
            cookie: foreignCookie,
            body: {
              name: "Foreign synthetic",
              email: "foreign-contact@example.invalid",
              tag: tags[0],
              consent: true,
            },
          })
        ).status,
        201,
      );
      const createCampaign = async (name, segment = "") => {
        const result = await s.request("/api/campaigns", {
          method: "POST",
          cookie,
          body: { ...validCampaign, name, segment },
        });
        assert.equal(result.status, 201);
        return result.data;
      };
      const categorized = [];
      for (const tag of tags) {
        const campaign = await createCampaign(`Synthetic ${tag}`, tag);
        const review = await s.request(`/api/campaigns/${campaign.id}/review`, {
          cookie,
        });
        assert.equal(review.status, 200);
        assert.equal(review.data.eligible, 4999);
        categorized.push(campaign);
      }
      const all = await createCampaign("Synthetic all categories");
      await approveCampaign(s, cookie, all);
      await approveCampaign(s, cookie, categorized[0]);
      const queueStart = performance.now();
      const send = await s.request(`/api/campaigns/${all.id}/send`, {
        method: "POST",
        cookie,
        body: { confirmName: all.name },
      });
      const queueMs = Math.round(performance.now() - queueStart);
      assert.equal(send.status, 200);
      assert.equal(send.data.queued, 14997);
      assert.equal(send.data.mode, "ses");
      const stats = s.store.db
        .prepare(
          "SELECT COUNT(*) AS n, COUNT(DISTINCT email) AS recipients, COUNT(DISTINCT token) AS tokens FROM jobs WHERE tenant=? AND campaign=?",
        )
        .get(tenant, all.id);
      assert.deepEqual(
        { ...stats },
        { n: 14997, recipients: 14997, tokens: 14997 },
      );
      assert.equal(
        s.store.db
          .prepare(
            "SELECT COUNT(DISTINCT c.tag) AS n FROM jobs j JOIN contacts c ON c.id=j.contact WHERE j.campaign=?",
          )
          .get(all.id).n,
        3,
      );
      assert.equal(
        s.store.db
          .prepare("SELECT COUNT(*) AS n FROM jobs WHERE email=?")
          .get("foreign-contact@example.invalid").n,
        0,
      );
      for (let category = 0; category < 3; category++) {
        assert.equal(
          s.store.db
            .prepare("SELECT COUNT(*) AS n FROM jobs WHERE email=?")
            .get(`capacity-${category}-0@example.invalid`).n,
          0,
        );
      }
      const sample = s.store.db
        .prepare("SELECT html FROM jobs WHERE tenant=? AND email=?")
        .get(tenant, "capacity-1-1@example.invalid");
      assert.match(sample.html, /Olá, Synthetic 1-1/);
      const next = categorized[0];
      const blocked = await s.request(`/api/campaigns/${next.id}/send`, {
        method: "POST",
        cookie,
        body: { confirmName: next.name },
      });
      assert.equal(blocked.status, 400);
      assert.match(blocked.data.error, /cota SES disponível/);
      assert.equal(
        s.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n,
        14997,
      );
      assert.equal(aws.sends, 0);
      t.diagnostic(
        JSON.stringify({
          contacts: 15000,
          categories: tags.length,
          eligibleQueued: 14997,
          importMs,
          queueMs,
          externalSends: 0,
          scope:
            "Synthetic HTTP API, in-memory SQLite and fake AWS; no worker execution",
        }),
      );
    } finally {
      await s.close();
    }
  },
);

test("SES diagnostics and send gates block sandbox, demo accounts and unrelated owners", async () => {
  const aws = fakeAWS({ sandbox: true });
  const s = await setup({ env: sesEnv, ...aws });
  try {
    const cookie = await s.register(),
      other = await s.register("other@example.com"),
      demo = await s.demo();
    for (const userCookie of [other, demo])
      assert.equal(
        (
          await s.request("/api/provider/check", {
            method: "POST",
            cookie: userCookie,
            body: {},
          })
        ).status,
        403,
      );
    const check = await s.request("/api/provider/check", {
      method: "POST",
      cookie,
      body: {},
    });
    assert.equal(check.data.ready, false);
    assert.equal(check.data.diagnostics.account.sandbox, true);
    const campaign = await ready(s, cookie);
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/send`, {
          method: "POST",
          cookie,
          body: { confirmName: campaign.name },
        })
      ).status,
      403,
    );
    assert.equal(aws.sends, 0);
    assert.equal(
      s.store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n,
      0,
    );
  } finally {
    await s.close();
  }
});

test("SES queue sends through v2, records acceptance and supports one-click cancellation", async () => {
  const aws = fakeAWS(),
    s = await setup({ env: sesEnv, ...aws });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    await approveCampaign(s, cookie, campaign);
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/send`, {
          method: "POST",
          cookie,
          body: { confirmName: campaign.name },
        })
      ).status,
      200,
    );
    await s.tick();
    const job = s.store.db.prepare("SELECT * FROM jobs").get();
    assert.equal(aws.sends, 1);
    assert.equal(job.mode, "ses");
    assert.equal(job.status, "accepted");
    assert.equal(job.provider_id, "ses-message-1");
    const response = await fetch(`${s.base}/u/${job.token}/one-click`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "List-Unsubscribe=One-Click",
    });
    assert.equal(response.status, 200);
    assert.equal(
      s.store.contacts(
        (await s.request("/api/state", { cookie })).data.user.tenant,
      )[0].status,
      "unsubscribed",
    );
  } finally {
    await s.close();
  }
});

test("SES remaining quota includes jobs already queued; ambiguous errors are not retried", async () => {
  const aws = fakeAWS({ remaining: 1, failSend: true }),
    s = await setup({ env: sesEnv, ...aws });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    const second = (
      await s.request("/api/campaigns", {
        method: "POST",
        cookie,
        body: { ...validCampaign, name: "Segunda" },
      })
    ).data;
    await approveCampaign(s, cookie, campaign);
    await approveCampaign(s, cookie, second);
    const send = (c) =>
      s.request(`/api/campaigns/${c.id}/send`, {
        method: "POST",
        cookie,
        body: { confirmName: c.name },
      });
    assert.equal((await send(campaign)).status, 200);
    assert.equal((await send(second)).status, 400);
    await s.tick();
    await s.tick();
    assert.equal(aws.sends, 1);
    assert.equal(
      s.store.db.prepare("SELECT status FROM jobs").get().status,
      "failed",
    );
  } finally {
    await s.close();
  }
});

test("SES permission errors clear readiness and never disclose AWS internals", async () => {
  const aws = fakeAWS({ denied: true }),
    s = await setup({ env: sesEnv, ...aws });
  try {
    const cookie = await s.register();
    const result = await s.request("/api/provider/check", {
      method: "POST",
      cookie,
      body: {},
    });
    assert.equal(result.data.ready, false);
    assert.match(result.data.diagnostics.error, /permissões/);
    assert.doesNotMatch(
      JSON.stringify(result.data),
      /sensitive internal information/,
    );
  } finally {
    await s.close();
  }
});

test("SES requires a confirmed feedback pipeline before it allows a real campaign", async () => {
  const aws = fakeAWS({ pending: true }),
    s = await setup({ env: sesEnv, ...aws });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    assert.equal(
      (
        await s.request(`/api/campaigns/${campaign.id}/send`, {
          method: "POST",
          cookie,
          body: { confirmName: campaign.name },
        })
      ).status,
      403,
    );
    assert.equal(aws.sends, 0);
  } finally {
    await s.close();
  }
});

function feedback(
  type,
  recipient = "dest@example.com",
  bounceType = "Permanent",
) {
  return {
    eventType: type,
    mail: { messageId: "ses-message-1" },
    ...(type === "Delivery"
      ? { delivery: { recipients: [recipient] } }
      : type === "Bounce"
        ? {
            bounce: {
              bounceType,
              bouncedRecipients: [{ emailAddress: recipient }],
            },
          }
        : {
            complaint: { complainedRecipients: [{ emailAddress: recipient }] },
          }),
  };
}
test("SNS feedback is authenticated, deduplicated and scoped by SES message plus recipient", async () => {
  const aws = fakeAWS(),
    s = await setup({
      env: sesEnv,
      ...aws,
      verifySns: async (message) => {
        if (message.Signature !== "test-verified-signature")
          throw new InvalidSnsMessageError("invalid");
      },
    });
  try {
    const cookie = await s.register(),
      campaign = await ready(s, cookie);
    await approveCampaign(s, cookie, campaign);
    await s.request(`/api/campaigns/${campaign.id}/send`, {
      method: "POST",
      cookie,
      body: { confirmName: campaign.name },
    });
    await s.tick();
    const eventTimestamp = new Date().toISOString();
    const post = (id, event, signature = "test-verified-signature") =>
      s.request("/webhooks/ses", {
        method: "POST",
        body: {
          Type: "Notification",
          MessageId: id,
          Timestamp: eventTimestamp,
          TopicArn: sesEnv.SES_SNS_TOPIC_ARN,
          Signature: signature,
          Message: JSON.stringify(event),
        },
      });
    assert.equal(
      (await post("invalid", feedback("Bounce"), "forged")).status,
      403,
    );
    assert.equal(
      s.store.db.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n,
      0,
    );
    assert.equal(
      (await post("wrong-recipient", feedback("Bounce", "someone@example.com")))
        .status,
      503,
    );
    assert.equal(
      (await post("delivery-1", feedback("Delivery"))).data.processed,
      1,
    );
    assert.equal(
      (await post("delivery-1", feedback("Delivery"))).data.duplicate,
      true,
    );
    assert.equal(
      s.store.db.prepare("SELECT COUNT(*) AS n FROM sns_event_identities").get().n,
      1,
    );
    await post("bounce-1", feedback("Bounce"));
    await post("late-delivery", feedback("Delivery"));
    assert.equal(
      s.store.db.prepare("SELECT status FROM job_feedback").get().status,
      "bounced",
    );
    assert.equal(
      s.store.db.prepare("SELECT status FROM contacts").get().status,
      "unsubscribed",
    );
    await post("complaint-1", feedback("Complaint"));
    const state = (await s.request("/api/state", { cookie })).data;
    assert.equal(state.inbox[0].delivery_status, "complained");
    assert.equal(state.feedbackStats[0].count, 1);
    assert.equal(
      state.deliveryStats.find((x) => x.status === "accepted").count,
      1,
    );
    const other = await s.register("other@example.com");
    assert.equal(
      (await s.request("/api/state", { cookie: other })).data.feedbackStats
        .length,
      0,
    );
  } finally {
    await s.close();
  }
});

test("SNS endpoint distinguishes invalid input from unavailable verifier and storage", async () => {
  let failure, checks = 0;
  const s = await setup({ env: sesEnv, verifySns: async () => { checks++; if (failure) throw failure; } });
  const notification = { Type: "Notification", MessageId: "sns-fixture", Timestamp: new Date().toISOString(), TopicArn: sesEnv.SES_SNS_TOPIC_ARN, Message: JSON.stringify({ eventType: "Delivery", mail: { messageId: "provider-fixture" }, delivery: { recipients: ["fake@example.invalid"] } }) };
  const post = (body) => s.request("/webhooks/ses", { method: "POST", body });
  try {
    failure = new InvalidSnsMessageError("private invalid reason");
    assert.equal((await post(notification)).status, 403);
    failure = new Error("private transport reason");
    assert.equal((await post(notification)).status, 503);
    failure = undefined;
    const unsupported = await post({ ...notification, Message: JSON.stringify({ eventType: "Open", mail: { messageId: "fake-provider" } }) });
    assert.equal(unsupported.status, 503);
    assert.equal(unsupported.data.retry, true);
    assert.equal((await post({ ...notification, Message: "{" })).status, 503);
    assert.equal((await post({ ...notification, Message: JSON.stringify({ mail: {} }) })).status, 503);
    for (const type of ["Delivery", "Bounce", "Complaint"]) {
      const event = { eventType: type, mail: { messageId: "fake-provider" } };
      assert.equal((await post({ ...notification, Message: JSON.stringify(event) })).status, 503);
    }
    const redacted = { eventType: "Complaint", mail: { messageId: "fake-provider" }, complaint: { complainedRecipients: [{}] } };
    const redactedResult = await post({ ...notification, Message: JSON.stringify(redacted) });
    assert.equal(redactedResult.status, 503);
    assert.equal(redactedResult.data.retry, true);
    assert.equal(s.store.db.prepare("SELECT COUNT(*) AS n FROM provider_events").get().n, 0);
    assert.equal(s.store.db.prepare("SELECT COUNT(*) AS n FROM suppressions").get().n, 0);
    const badJson = await fetch(`${s.base}/webhooks/ses`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{" });
    assert.equal(badJson.status, 400);
    for (const contentType of ["text/plain", "application/json"]) {
      const priorChecks = checks;
      const duplicate = await fetch(`${s.base}/webhooks/ses`, { method: "POST", headers: { "content-type": contentType }, body: '{"Type":"Notification","Type":"SubscriptionConfirmation"}' });
      assert.equal(duplicate.status, 400);
      assert.equal(checks, priorChecks);
    }
    const confirmation = { Type: "SubscriptionConfirmation", TopicArn: sesEnv.SES_SNS_TOPIC_ARN, Token: "fake-token", SubscribeURL: "https://example.invalid/must-not-fetch" };
    s.store.db.exec("CREATE TRIGGER reject_sns_confirmation BEFORE INSERT ON meta WHEN NEW.key='sns_pending_confirmation' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END");
    assert.equal((await post(confirmation)).status, 503);
    s.store.db.exec("DROP TRIGGER reject_sns_confirmation");
    assert.equal((await post(confirmation)).status, 202);
    s.store.db.exec("DROP TABLE jobs");
    assert.equal((await post(notification)).status, 503);
  } finally { await s.close(); }
});

test("production disables public registration, demo and HTTP-origin mutations", async () => {
  const s = await setup({
    env: { NODE_ENV: "production", APP_URL: "https://posta.example.com" },
  });
  try {
    const session = await s.request("/api/session");
    assert.equal(session.data.registrationAvailable, false);
    assert.equal(session.data.demoAvailable, false);
    assert.equal(
      (await s.request("/api/auth/register", { method: "POST", body: {} }))
        .status,
      403,
    );
    assert.equal(
      (await s.request("/api/auth/demo", { method: "POST", body: {} })).status,
      403,
    );
    assert.equal(
      (
        await s.request("/api/auth/login", {
          method: "POST",
          body: {},
          headers: { Origin: "http://posta.example.com" },
        })
      ).status,
      403,
    );
  } finally {
    await s.close();
  }
});

test("intenção HTTP exige sessão, mantém gate fechado e cancela por operação", async () => {
  const s=await setup();
  try {
    s.store.db.exec(CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL);
    const cookie=await s.register(); const campaign=await ready(s,cookie);
    const url=`/api/campaigns/${campaign.id}/schedule-intents`;
    const operations=`/api/campaigns/${campaign.id}/schedule-operations`;
    const reviews=`/api/campaigns/${campaign.id}/revisions`;
    const rev=await s.request(reviews,{method:'POST',cookie,body:{purpose:'Teste sintético',windowStart:'2020-01-01T00:00:00Z',windowEnd:'2099-01-01T00:00:00Z'}});
    assert.equal(rev.status,201,JSON.stringify(rev.data));
    assert.equal((await s.request(`${reviews}/${rev.data.id}/approve`,{method:'POST',cookie,body:{}})).status,200);
    const body={action:'create',revision:rev.data.id,dueAt:'2098-01-01T00:00:00Z',mode:'ses'};
    const op=`${operations}/cc820e3c-5eb1-41c4-b63e-7049e8bcbdee`;
    assert.equal((await s.request(op,{method:'POST',body})).status,401);
    assert.equal((await s.request(op,{method:'POST',cookie,body:{...body,actor:'forjado'}})).status,400);
    const first=await s.request(op,{method:'POST',cookie,body});
    assert.equal(first.status,200,JSON.stringify(first.data)); assert.equal(first.data.result.status,'pending_safety_gate');
    assert.deepEqual((await s.request(op,{method:'POST',cookie,body})).data,first.data);
    const other=await s.register('other@example.com'); assert.equal((await s.request(url,{cookie:other})).status,404);
    const tenant=s.store.db.prepare('SELECT tenant FROM entities WHERE id=?').get(campaign.id).tenant;
    s.store.save(tenant,'campaigns',{...s.store.get(tenant,'campaigns',campaign.id),subject:'Conteúdo alterado'},campaign.id);
    const listed=await s.request(url,{cookie}); assert.equal(listed.data[0].approvalState,'invalidated');
    assert.equal(listed.data[0].status,'pending_safety_gate');
    const cancel=`${operations}/cc820e3c-5eb1-41c4-b63e-7049e8bcbdef`;
    const cancelBody={action:'cancel',intentId:first.data.result.id};
    assert.equal((await s.request(cancel,{method:'POST',cookie,body:cancelBody})).data.result.status,'cancelled');
    assert.equal((await s.request(url,{cookie})).data[0].status,'cancelled');
    assert.equal(s.store.db.prepare('SELECT COUNT(*) n FROM jobs').get().n,0);
  } finally {await s.close();}
});

test('HTTP reconcilia operação ou fecha pedido tardio com sessão e isolamento',async()=>{
 const s=await setup();
 try {
  s.store.db.exec(CAMPAIGN_SCHEDULE_SCHEMA_SQL+SCHEDULE_OPERATIONS_SCHEMA_SQL);
  const cookie=await s.register(); const campaign=await ready(s,cookie); await approveCampaign(s,cookie,campaign);
  const revision=s.store.db.prepare('SELECT id FROM campaign_revisions WHERE campaign=?').get(campaign.id).id;
  const base=`/api/campaigns/${campaign.id}/schedule-operations`;
  const id='cc820e3c-5eb1-41c4-b63e-7049e8bcbdee';
  const payload={action:'create',revision,dueAt:'2098-01-01T00:00:00Z',mode:'ses'};
  assert.equal((await s.request(`${base}/${id}`)).status,401);
  assert.equal((await s.request(`${base}/${id}`,{cookie})).status,404);
  assert.equal((await s.request(`${base}/${id}/close`,{method:'POST',cookie,body:payload})).data.state,'closed');
  assert.equal((await s.request(`${base}/${id}`,{method:'POST',cookie,body:payload})).data.state,'closed');
  const legacy=`/api/campaigns/${campaign.id}/schedule-intents`;
  assert.equal((await s.request(legacy,{method:'POST',cookie,body:{revision,dueAt:payload.dueAt,mode:payload.mode}})).status,410);
  assert.equal(s.store.db.prepare('SELECT count(*) n FROM campaign_schedule_intents').get().n,0);
  assert.equal((await s.request(`${base}/${id}`,{method:'POST',cookie,body:{...payload,mode:'smtp'}})).status,409);
  const id2='cc820e3c-5eb1-41c4-b63e-7049e8bcbdef';
  const result=await s.request(`${base}/${id2}`,{method:'POST',cookie,body:payload});
  assert.equal(result.data.state,'completed');
  const intentId=result.data.result.id;
  const cancelId='cc820e3c-5eb1-41c4-b63e-7049e8bcbded';
  const cancelPayload={action:'cancel',intentId};
  assert.equal((await s.request(`${base}/${cancelId}/close`,{method:'POST',cookie,body:cancelPayload})).data.state,'closed');
  assert.equal((await s.request(`${legacy}/${intentId}/cancel`,{method:'POST',cookie,body:{}})).status,410);
  assert.equal((await s.request(`${legacy}`,{cookie})).data[0].status,'pending_safety_gate');
  assert.equal(s.store.db.prepare("SELECT count(*) n FROM campaign_schedule_audit WHERE action='cancel'").get().n,0);
  assert.deepEqual((await s.request(`${base}/${id2}`,{cookie})).data,result.data);
  const other=await s.register('different@example.com');
  assert.equal((await s.request(`${base}/${id2}`,{cookie:other})).status,404);
  assert.equal(s.store.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
 } finally {await s.close();}
});
