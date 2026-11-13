import test from "node:test";
import assert from "node:assert/strict";
import { queueFixture, campaignInput } from "./helpers/queue-fixture.mjs";

const edit = (contact, name, tag) => ({
  name,
  tag,
  expected: { name: contact.name, tag: contact.tag },
});
const batch = (contacts, tag) => ({
  tag,
  contacts: contacts.map((c) => ({ id: c.id, expectedTag: c.tag })),
});

test("editing a contact changes only name/tag and preserves queued message snapshots", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  await s.control("simulate");
  await s.control("pause");
  const contact = s.contacts[0],
    jobs = s.jobs().map((j) => ({ ...j }));
  const result = await s.request(
    `/api/contacts/${contact.id}`,
    "PATCH",
    edit(contact, "Nome corrigido", "eSocial"),
  );
  assert.equal(result.status, 200);
  assert.deepEqual(result.data, {
    ...contact,
    name: "Nome corrigido",
    tag: "eSocial",
  });
  assert.deepEqual(
    s.jobs().map((j) => ({ ...j })),
    jobs,
  );
  const segment = await s.request("/api/segments", "POST", {
    name: "eSocial",
    tag: "eSocial",
  });
  assert.equal(segment.status, 201);
  const campaign = (
    await s.request("/api/campaigns", "POST", {
      ...campaignInput,
      segment: "eSocial",
    })
  ).data;
  assert.equal(
    (await s.request(`/api/campaigns/${campaign.id}/review`)).data.eligible,
    1,
  );
  await s.request(`/api/campaigns/${campaign.id}/simulate`, "POST", {});
  assert.match(
    s.store.db
      .prepare("SELECT html FROM jobs WHERE campaign=?")
      .get(campaign.id).html,
    /Nome corrigido/,
  );
});

test("editing a cancelled contact never reinstates consent, subscription or pending jobs", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const contact = s.contacts[0];
  await s.control("simulate");
  await s.request(`/api/contacts/${contact.id}`, "PATCH", {
    status: "unsubscribed",
  });
  s.store.db
    .prepare("UPDATE contacts SET consent=0 WHERE id=?")
    .run(contact.id);
  const suppression = {
    ...s.store.db
      .prepare("SELECT * FROM suppressions WHERE tenant=? AND email=?")
      .get(s.tenant, contact.email),
  };
  const result = await s.request(
    `/api/contacts/${contact.id}`,
    "PATCH",
    edit(contact, "Nome revisado", "Outra"),
  );
  assert.equal(result.status, 200);
  assert.equal(result.data.status, "unsubscribed");
  assert.equal(result.data.consent, false);
  assert.deepEqual(
    {
      ...s.store.db
        .prepare("SELECT * FROM suppressions WHERE tenant=? AND email=?")
        .get(s.tenant, contact.email),
    },
    suppression,
  );
  assert.equal(
    s.jobs().find((j) => j.contact === contact.id).status,
    "suppressed",
  );
});

test("contact edits reject stale forms, invalid inputs and attempts to alter protected fields", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const contact = s.contacts[0],
    path = `/api/contacts/${contact.id}`;
  assert.equal(
    (await s.request(path, "PATCH", edit(contact, "Atualizado", "Novo")))
      .status,
    200,
  );
  assert.equal(
    (await s.request(path, "PATCH", edit(contact, "Sobrescrita", "Velho")))
      .status,
    409,
  );
  const updated = { ...contact, name: "Atualizado", tag: "Novo" };
  const invalid = [
    { ...edit(updated, "Nome", "Tag"), email: "other@example.com" },
    { ...edit(updated, "Nome", "Tag"), consent: true },
    { ...edit(updated, "Nome", "Tag"), status: "subscribed" },
    edit(updated, " ", "Tag"),
    edit(updated, "Nome", "x".repeat(81)),
    { name: "Nome", tag: "Tag" },
    { name: "Nome", expected: { name: updated.name, tag: updated.tag } },
    { status: "subscribed" },
  ];
  for (const body of invalid)
    assert.equal((await s.request(path, "PATCH", body)).status, 400);
  assert.deepEqual(
    s.store.contacts(s.tenant).find((c) => c.id === contact.id),
    updated,
  );
});

test("single and batch tag edits require authentication and tenant ownership", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const contact = s.contacts[0],
    foreign = await s.register("foreign@example.com");
  for (const cookie of ["", foreign]) {
    assert.equal(
      (
        await s.request(
          `/api/contacts/${contact.id}`,
          "PATCH",
          edit(contact, "Novo", "Tag"),
          cookie,
        )
      ).status,
      cookie ? 404 : 401,
    );
    assert.equal(
      (
        await s.request(
          "/api/contacts/tags",
          "PATCH",
          batch([contact], "Tag"),
          cookie,
        )
      ).status,
      cookie ? 404 : 401,
    );
  }
  assert.equal(
    s.store.contacts(s.tenant).find((c) => c.id === contact.id).tag,
    "Cursos",
  );
});

test("batch updates tags atomically while preserving consent, suppressions and jobs", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  await s.control("simulate");
  await s.request(`/api/contacts/${s.contacts[0].id}`, "PATCH", {
    status: "unsubscribed",
  });
  const before = s.store.contacts(s.tenant),
    jobs = s.jobs().map((j) => ({ ...j }));
  const suppressed = s.store.db
    .prepare("SELECT * FROM suppressions")
    .all()
    .map((c) => ({ ...c }));
  const result = await s.request(
    "/api/contacts/tags",
    "PATCH",
    batch(before, "Histórico: eSocial"),
  );
  assert.deepEqual(result.data, { updated: 3, tag: "Histórico: eSocial" });
  assert.deepEqual(
    s.store.contacts(s.tenant),
    before.map((c) => ({ ...c, tag: "Histórico: eSocial" })),
  );
  assert.deepEqual(
    s.jobs().map((j) => ({ ...j })),
    jobs,
  );
  assert.deepEqual(
    s.store.db
      .prepare("SELECT * FROM suppressions")
      .all()
      .map((c) => ({ ...c })),
    suppressed,
  );
  const clear = await s.request(
    "/api/contacts/tags",
    "PATCH",
    batch(s.store.contacts(s.tenant), ""),
  );
  assert.equal(clear.status, 200);
  assert.ok(s.store.contacts(s.tenant).every((c) => c.tag === ""));
});

test("batch rejects any stale or missing tag without partially changing the other contacts", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const expected = batch(s.contacts, "Novo");
  await s.request(
    `/api/contacts/${s.contacts[1].id}`,
    "PATCH",
    edit(s.contacts[1], "Mudou", "Alterada"),
  );
  const before = s.store.contacts(s.tenant);
  assert.equal(
    (await s.request("/api/contacts/tags", "PATCH", expected)).status,
    409,
  );
  assert.deepEqual(s.store.contacts(s.tenant), before);
  assert.equal(
    (
      await s.request("/api/contacts/tags", "PATCH", {
        tag: "Novo",
        contacts: [
          ...batch(before, "Novo").contacts,
          { id: "missing", expectedTag: "" },
        ],
      })
    ).status,
    404,
  );
  assert.deepEqual(s.store.contacts(s.tenant), before);
});

test("batch rejects duplicates, oversized batches and unexpected protected fields", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const item = batch(s.contacts, "Novo").contacts[0];
  for (const body of [
    { tag: "Novo", contacts: [item, item] },
    { tag: "Novo", contacts: [] },
    {
      tag: "Novo",
      contacts: Array.from({ length: 1001 }, (_, i) => ({
        id: String(i),
        expectedTag: "Cursos",
      })),
    },
    { ...batch(s.contacts, "Novo"), consent: true },
    { ...batch(s.contacts, "Novo"), tag: "x".repeat(81) },
    { contacts: [item] },
  ])
    assert.equal(
      (await s.request("/api/contacts/tags", "PATCH", body)).status,
      400,
    );
  assert.ok(s.store.contacts(s.tenant).every((c) => c.tag === "Cursos"));
});

test("reimporting duplicates still preserves explicit name/tag edits and suppression", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const contact = s.contacts[0];
  await s.request(
    `/api/contacts/${contact.id}`,
    "PATCH",
    edit(contact, "Revisado", "Revisada"),
  );
  await s.request(`/api/contacts/${contact.id}`, "PATCH", {
    status: "unsubscribed",
  });
  const imported = await s.request("/api/contacts/import", "POST", {
    consent: true,
    csv: `nome,email,tag\nNome antigo,${contact.email},Cursos`,
  });
  assert.equal(imported.data.duplicates, 1);
  const after = s.store.contacts(s.tenant).find((c) => c.id === contact.id);
  assert.equal(after.name, "Revisado");
  assert.equal(after.tag, "Revisada");
  assert.equal(after.status, "unsubscribed");
});
