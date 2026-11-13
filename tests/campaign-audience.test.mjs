import test from "node:test";
import assert from "node:assert/strict";
import { queueFixture, campaignInput } from "./helpers/queue-fixture.mjs";

test("fixed campaign audience is normalized, reconciled and used without changing tags", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const tagsBefore = s.contacts.map(({ id, tag }) => ({ id, tag }));
  const created = await s.request("/api/campaigns", "POST", {
    ...campaignInput,
    name: "Campanha com público fixo",
    audienceMode: "fixed",
    audienceName: "Núcleo revisado",
    audienceEmails: [
      s.contacts[0].email.toUpperCase(),
      s.contacts[0].email,
      s.contacts[1].email,
    ],
    segment: "",
  });
  assert.equal(created.status, 201);
  assert.deepEqual(created.data.audienceEmails, [
    s.contacts[0].email,
    s.contacts[1].email,
  ]);

  const review = await s.request(
    `/api/campaigns/${created.data.id}/review`,
  );
  assert.equal(review.status, 200);
  assert.equal(review.data.requested, 2);
  assert.equal(review.data.eligible, 2);
  assert.equal(review.data.excluded, 0);
  assert.equal(
    review.data.checks.find((check) => check.label === "Lista fixa reconciliada")
      .ok,
    true,
  );

  const queued = await s.request(
    `/api/campaigns/${created.data.id}/simulate`,
    "POST",
    {},
  );
  assert.deepEqual(queued.data, { queued: 2, mode: "local" });
  assert.deepEqual(
    s.store.db
      .prepare("SELECT email FROM jobs WHERE campaign=? ORDER BY email")
      .all(created.data.id)
      .map(({ email }) => email),
    [s.contacts[0].email, s.contacts[1].email].sort(),
  );
  assert.deepEqual(
    s.store
      .contacts(s.tenant)
      .map(({ id, tag }) => ({ id, tag }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    tagsBefore.sort((a, b) => a.id.localeCompare(b.id)),
  );
});

test("fixed audience blocks enqueue when an approved address is no longer eligible", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  await s.request(`/api/contacts/${s.contacts[1].id}`, "PATCH", {
    status: "unsubscribed",
  });
  const created = await s.request("/api/campaigns", "POST", {
    ...campaignInput,
    name: "Campanha com divergência",
    audienceMode: "fixed",
    audienceName: "Núcleo revisado",
    audienceEmails: [s.contacts[0].email, s.contacts[1].email],
    segment: "",
  });
  const review = await s.request(
    `/api/campaigns/${created.data.id}/review`,
  );
  assert.equal(review.data.requested, 2);
  assert.equal(review.data.eligible, 1);
  assert.equal(review.data.excluded, 1);
  assert.equal(review.data.ready, false);
  const blocked = await s.request(
    `/api/campaigns/${created.data.id}/simulate`,
    "POST",
    {},
  );
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /Lista fixa reconciliada/);
  assert.equal(
    s.store.db
      .prepare("SELECT COUNT(*) AS n FROM jobs WHERE campaign=?")
      .get(created.data.id).n,
    0,
  );
});
