import { createApp } from "./app-fixture.mjs";
import assert from "node:assert/strict";
import { CONSENT_LEDGER_SCHEMA_SQL, grantExplicitConsent } from "../../server/consent-ledger.mjs";

// Explicit synthetic grants for fixtures exercising real-send guards. This is
// never loaded by the runtime and does not backfill operational contacts.
export function grantFixtureConsent(fixture, purpose) {
  const db=fixture.store.db;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='intake_subscription_epochs'").get()) db.exec(CONSENT_LEDGER_SCHEMA_SQL);
  const actor=db.prepare("SELECT id FROM users WHERE tenant=? ORDER BY id LIMIT 1").get(fixture.tenant)?.id;
  for (const contact of fixture.store.contacts(fixture.tenant)) {
    if (!contact.consent || contact.status !== 'subscribed' || db.prepare('SELECT 1 FROM suppressions WHERE tenant=? AND email=?').get(fixture.tenant,contact.email)) continue;
    if (!db.prepare('SELECT 1 FROM intake_subscription_epochs WHERE tenant=? AND contact=? AND purpose_id=? AND current=1').get(fixture.tenant,contact.id,purpose))
      grantExplicitConsent(db,{tenant:fixture.tenant,contact:contact.id,purpose,actor,evidence:'consentimento sintetico de teste',now:new Date()});
  }
}

export const campaignInput = {
  name: "Campanha controlada",
  subject: "Teste sintético",
  senderName: "Empresa",
  senderEmail: "owner@example.com",
  replyTo: "owner@example.com",
  segment: "Cursos",
  blocks: [{ id: "title", type: "heading", content: "Olá, {{nome}}" }],
};

export async function queueFixture({
  count = 3,
  env = {},
  transport,
  dbPath = ":memory:",
  ...options
} = {}) {
  const calls = [];
  const app = createApp({
    dbPath,
    ...options,
    env: {
      NODE_ENV: "test",
      REGISTRATION_ENABLED: "true",
      DEMO_ENABLED: "false",
      EMAIL_PROVIDER: "smtp",
      SEND_ENABLED: "true",
      TEST_SEND_ENABLED: "false",
      APP_URL: "https://posta.example.com",
      VERIFIED_SENDER_EMAIL: "owner@example.com",
      SMTP_HOST: "smtp.example.invalid",
      SMTP_USER: "synthetic",
      SMTP_PASSWORD: "synthetic-fixture",
      ...env,
    },
    transport: transport || {
      async sendMail(message) {
        calls.push(message);
        return {
          accepted: [message.to],
          messageId: `synthetic-${calls.length}`,
        };
      },
    },
  });
  const server = app.app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  async function request(path, method = "GET", body, cookie = ownerCookie) {
    const response = await fetch(base + path, {
      method,
      headers: {
        "X-Posta-Request": "1",
        ...(cookie ? { Cookie: cookie } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: response.status,
      data: await response.json(),
      cookie: response.headers.get("set-cookie")?.split(";")[0],
    };
  }
  let ownerCookie = "";
  async function register(email) {
    const result = await request(
      "/api/auth/register",
      "POST",
      {
        name: "Proprietário",
        company: "Empresa sintética",
        email,
        password: "senha-sintetica-longa-123",
      },
      "",
    );
    assert.equal(result.status, 201);
    return result.cookie;
  }
  ownerCookie = await register("owner@example.com");
  const state = (await request("/api/state")).data;
  await request("/api/settings", "PUT", {
    ...state.settings,
    address: "Rua de teste, 100",
  });
  const contacts = [];
  for (let i = 0; i < count; i++) {
    const result = await request("/api/contacts", "POST", {
      name: `Pessoa ${i}`,
      email: `pessoa${i}@example.invalid`,
      tag: "Cursos",
      consent: true,
    });
    assert.equal(result.status, 201);
    contacts.push(result.data);
  }
  const created = await request("/api/campaigns", "POST", campaignInput);
  assert.equal(created.status, 201);
  const campaign = created.data;
  const control = (action, body = { confirmName: campaign.name }, cookie) =>
    request(`/api/campaigns/${campaign.id}/${action}`, "POST", body, cookie);
  return {
    ...app,
    calls,
    base,
    contacts,
    campaign,
    cookie: ownerCookie,
    tenant: state.user.tenant,
    request,
    register,
    control,
    current: () => app.store.get(state.user.tenant, "campaigns", campaign.id),
    jobs: () =>
      app.store.db
        .prepare(
          "SELECT * FROM jobs WHERE tenant=? AND campaign=? ORDER BY email",
        )
        .all(state.user.tenant, campaign.id),
    async close() {
      await new Promise((resolve) => server.close(resolve));
      app.store.db.close();
    },
  };
}
