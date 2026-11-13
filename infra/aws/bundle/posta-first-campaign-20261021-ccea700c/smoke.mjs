import assert from "node:assert/strict";
import { createApp } from "/app/server/app.mjs";

const instance = createApp({
  dbPath: ":memory:",
  env: {
    NODE_ENV: "test",
    REGISTRATION_ENABLED: "true",
    DEMO_ENABLED: "false",
    SEND_ENABLED: "false",
    TEST_SEND_ENABLED: "false",
    APP_URL: "https://posta.example.invalid",
  },
});
const server = instance.app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const base = `http://127.0.0.1:${server.address().port}`;
let cookie = "";
const request = async (path, method = "GET", body) => {
  const response = await fetch(base + path, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  cookie ||= response.headers.get("set-cookie")?.split(";")[0] || "";
  return { status: response.status, data: await response.json() };
};
try {
  assert.equal(
    (
      await request("/api/auth/register", "POST", {
        name: "Operador",
        company: "RH Cursos",
        email: "owner@example.com",
        password: "senha-sintetica-longa-123",
      })
    ).status,
    201,
  );
  const state = (await request("/api/state")).data;
  await request("/api/settings", "PUT", {
    ...state.settings,
    address: "Rua de validação, 100",
  });
  for (const [email, tag] of [
    ["a@example.invalid", "Histórico: eSocial"],
    ["b@example.invalid", "Outra tag"],
  ])
    assert.equal(
      (
        await request("/api/contacts", "POST", {
          name: email[0].toUpperCase(),
          email,
          tag,
          consent: true,
        })
      ).status,
      201,
    );
  const campaign = (
    await request("/api/campaigns", "POST", {
      name: "Smoke de lista fixa",
      subject: "Validação",
      senderName: "RH Cursos",
      senderEmail: "owner@example.com",
      replyTo: "owner@example.com",
      audienceMode: "fixed",
      audienceName: "Lista revisada",
      audienceEmails: ["A@example.invalid", "b@example.invalid"],
      segment: "",
      blocks: [{ id: "title", type: "heading", content: "Olá, {{nome}}" }],
    })
  ).data;
  const review = (await request(`/api/campaigns/${campaign.id}/review`)).data;
  assert.equal(review.eligible, 2);
  assert.equal(review.excluded, 0);
  const simulation = await request(
    `/api/campaigns/${campaign.id}/simulate`,
    "POST",
    {},
  );
  assert.deepEqual(simulation.data, { queued: 2, mode: "local" });
  const contacts = instance.store.contacts(state.user.tenant);
  assert.deepEqual(
    contacts.map(({ email, tag }) => ({ email, tag })).sort((a, b) => a.email.localeCompare(b.email)),
    [
      { email: "a@example.invalid", tag: "Histórico: eSocial" },
      { email: "b@example.invalid", tag: "Outra tag" },
    ],
  );
  process.stdout.write(
    `${JSON.stringify({ fixedAudience: true, queued: 2, tagsPreserved: true, externalMessagesSent: 0 })}\n`,
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  instance.store.db.close();
}
