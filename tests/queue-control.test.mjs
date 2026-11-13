import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { queueFixture as baseQueueFixture, campaignInput, grantFixtureConsent } from "./helpers/queue-fixture.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";

async function approve(s, campaign = s.campaign) {
  grantFixtureConsent(s, 'marketing');
  const url = `/api/campaigns/${campaign.id}/revisions`;
  const review = await s.request(url, "POST", {
    purpose: "marketing",
    windowStart: "2020-01-01T00:00:00Z",
    windowEnd: "2099-01-01T00:00:00Z",
  });
  assert.equal(review.status, 201, JSON.stringify(review.data));
  const approval = await s.request(`${url}/${review.data.id}/approve`, "POST", {});
  assert.equal(approval.status, 200, JSON.stringify(approval.data));
  return review.data.id;
}

async function queueFixture(options) {
  const s = await baseQueueFixture(options);
  s.store.db.exec(APPROVAL_SCHEMA_SQL);
  await approve(s);
  return s;
}

async function waitForBarrier(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("Barreira sintética não foi alcançada em 5 segundos")), 5000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

test("preexisting jobs prevent partial queue creation and require reconciliation", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const contact = s.contacts[1];
  s.store.db.prepare(`INSERT INTO jobs
    (id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "existing-job", s.tenant, s.campaign.id, contact.id, contact.email,
      "failed", "smtp", "existing", "existing", "{}", "owner@example.com", "existing-token", new Date().toISOString(),
    );
  const result = await s.control("send");
  assert.equal(result.status, 409);
  assert.match(result.data.error, /reconcilie/i);
  assert.deepEqual(s.jobs().map((job) => job.id), ["existing-job"]);
  assert.equal(s.current().status, "draft");
  assert.equal(s.calls.length, 0);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM campaign_job_approvals WHERE tenant=? AND campaign=?").get(s.tenant, s.campaign.id).n, 0);
});

test("queue insertion failure rolls back earlier jobs and preserves the campaign", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  // Reject the last recipient after earlier inserts have already executed.
  s.store.db.exec(`CREATE TRIGGER reject_synthetic_job BEFORE INSERT ON jobs
    WHEN NEW.email='pessoa2@example.invalid' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
  const result = await s.control("send");
  assert.equal(result.status, 500);
  assert.equal(s.jobs().length, 0);
  assert.equal(s.current().status, "draft");
  assert.equal(s.calls.length, 0);
  assert.equal(s.store.db.prepare("SELECT count(*) AS n FROM campaign_job_approvals WHERE tenant=? AND campaign=?").get(s.tenant, s.campaign.id).n, 0);
});

test("pause and repeated resume preserve pending jobs and never re-enqueue accepted jobs", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  assert.equal((await s.control("send")).status, 200);
  const ids = s.jobs().map((j) => j.id);
  assert.equal((await s.control("pause")).status, 200);
  assert.equal((await s.control("pause")).status, 200);
  await s.tick();
  assert.equal(s.calls.length, 0);
  assert.equal(s.current().status, "paused");
  assert.ok(s.jobs().every((j) => j.status === "queued"));
  await Promise.all([s.control("resume"), s.control("resume")]);
  await s.tick();
  await s.tick();
  assert.equal(s.calls.length, 3);
  assert.equal(s.current().status, "sent");
  assert.deepEqual(
    s.jobs().map((j) => j.id),
    ids,
  );
  assert.equal((await s.control("resume")).status, 409);
  assert.equal((await s.control("send")).status, 409);
});

test("pause during transmission allows only the claimed message to finish", async (t) => {
  let release, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let sends = 0;
  const s = await queueFixture({
    transport: {
      async sendMail(message) {
        sends++;
        if (sends === 1) {
          entered();
          await pending;
        }
        return {
          accepted: [message.to],
          messageId: `message-${sends}`,
        };
      },
    },
  });
  t.after(() => { release(); return s.close(); });
  assert.equal((await s.control("send")).status, 200);
  const tick = s.tick();
  await waitForBarrier(started);
  assert.equal((await s.control("pause")).status, 200);
  release();
  await tick;
  assert.equal(sends, 1);
  assert.equal(s.jobs().filter((j) => j.status === "accepted").length, 1);
  assert.equal(s.jobs().filter((j) => j.status === "queued").length, 2);
  await s.control("resume");
  await s.tick();
  assert.equal(sends, 3);
});

test("cancellation while transmitting preserves acceptance and cancels only pending jobs", async (t) => {
  let release, entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  let sends = 0;
  const s = await queueFixture({
    transport: {
      async sendMail(message) {
        sends++;
        entered();
        await pending;
        return {
          accepted: [message.to],
          messageId: "in-flight",
        };
      },
    },
  });
  t.after(() => { release(); return s.close(); });
  assert.equal((await s.control("send")).status, 200);
  const tick = s.tick();
  await waitForBarrier(started);
  assert.equal(
    (await s.control("cancel", { confirmName: "wrong" })).status,
    400,
  );
  assert.equal((await s.control("cancel")).status, 200);
  release();
  await tick;
  await s.tick();
  assert.equal(sends, 1);
  assert.equal(s.current().status, "cancelled");
  assert.equal(s.jobs().filter((j) => j.status === "cancelled").length, 2);
  assert.equal(s.jobs().filter((j) => j.status === "accepted").length, 1);
  assert.equal((await s.control("cancel")).status, 200);
  assert.equal((await s.control("resume")).status, 409);
});

test("queue controls require authentication and tenant ownership", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  const foreign = await s.register("other@example.com");
  await s.control("send");
  for (const action of ["pause", "resume", "cancel"]) {
    assert.equal(
      (await s.control(action, { confirmName: s.campaign.name }, "")).status,
      401,
    );
    assert.equal(
      (await s.control(action, { confirmName: s.campaign.name }, foreign))
        .status,
      404,
    );
  }
  assert.equal(s.current().status, "queued");
});

test("paused rows do not starve another campaign behind the worker batch limit", async (t) => {
  const s = await queueFixture({ count: 25 });
  t.after(() => s.close());
  await s.control("send");
  await s.control("pause");
  const second = (
    await s.request("/api/campaigns", "POST", {
      ...campaignInput,
      name: "Segunda",
    })
  ).data;
  await approve(s, second);
  await s.request(`/api/campaigns/${second.id}/send`, "POST", {
    confirmName: second.name,
  });
  await s.tick();
  assert.equal(s.calls.length, 20);
  assert.ok(s.jobs().every((j) => j.status === "queued"));
});

test("restart preserves pause, blocks real queues and never retries ambiguous work", async () => {
  const directory = mkdtempSync(join(tmpdir(), "posta-restart-"));
  const dbPath = join(directory, "fixture.sqlite");
  let s;
  try {
    s = await queueFixture({ dbPath });
    await s.control("send");
    s.store.db
      .prepare("UPDATE jobs SET status='processing' WHERE id=?")
      .run(s.jobs()[0].id);
    const campaign = s.campaign,
      tenant = s.tenant,
      cookie = s.cookie;
    await s.close();
    s = null;
    // Open without populating another fixture: the production initializer is what is under test.
    const { createApp } = await import("./helpers/app-fixture.mjs");
    const app = createApp({
      dbPath,
      env: { NODE_ENV: "test", EMAIL_PROVIDER: "smtp", SEND_ENABLED: "false" },
    });
    try {
      assert.equal(
        app.store.get(tenant, "campaigns", campaign.id).status,
        "paused",
      );
      assert.match(
        app.store.get(tenant, "campaigns", campaign.id).pauseReason,
        /reiniciado/,
      );
      await app.tick();
      const states = app.store.db
        .prepare("SELECT status,COUNT(*) AS n FROM jobs GROUP BY status")
        .all();
      assert.equal(states.find((j) => j.status === "failed").n, 1);
      assert.equal(states.find((j) => j.status === "queued").n, 2);
      assert.ok(cookie);
    } finally {
      app.store.db.close();
    }
  } finally {
    if (s) await s.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unavailable provider pauses instead of failing pending jobs", async (t) => {
  const s = await queueFixture({ env: { SEND_ENABLED: "false" } });
  t.after(() => s.close());
  // Synthetic legacy queue, as could exist when an administrator disables sending.
  await s.control("simulate");
  s.store.db.prepare("UPDATE jobs SET mode='smtp'").run();
  s.store.save(
    s.tenant,
    "campaigns",
    { ...s.current(), sendMode: "smtp" },
    s.campaign.id,
  );
  await s.tick();
  assert.equal(s.current().status, "paused");
  assert.ok(s.jobs().every((j) => j.status === "queued"));
  assert.equal((await s.control("resume")).status, 403);
  assert.equal(s.calls.length, 0);
});

test("cancelling a schedule prevents a due local simulation", async (t) => {
  const s = await queueFixture();
  t.after(() => s.close());
  await s.request(`/api/campaigns/${s.campaign.id}/schedule`, "POST", {
    date: new Date(Date.now() + 120000).toISOString(),
  });
  await s.control("cancel");
  await s.tick();
  assert.equal(s.jobs().length, 0);
  assert.equal(s.current().status, "cancelled");
});

const sesSettings = {
  EMAIL_PROVIDER: "ses",
  AWS_REGION: "us-east-2",
  SES_OWNER_EMAIL: "owner@example.com",
  SES_IDENTITY: "example.com",
  SES_CONFIGURATION_SET: "synthetic",
  SES_SNS_TOPIC_ARN: "arn:aws:sns:us-east-2:123456789012:synthetic",
  SES_SNS_SUBSCRIPTION_ARN:
    "arn:aws:sns:us-east-2:123456789012:synthetic:subscription",
};
function diagnosticGate() {
  let entered,
    release,
    sends = 0;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return {
    started,
    release: () => release(),
    get sends() {
      return sends;
    },
    sesClient: {
      async send(command) {
        switch (command.constructor.name) {
          case "GetAccountCommand":
            entered();
            await gate;
            return {
              SendingEnabled: true,
              ProductionAccessEnabled: true,
              SendQuota: {
                Max24HourSend: 100,
                SentLast24Hours: 0,
                MaxSendRate: 1,
              },
            };
          case "GetEmailIdentityCommand":
            return {
              VerifiedForSendingStatus: true,
              DkimAttributes: {
                Status: "SUCCESS",
                SigningEnabled: true,
                Tokens: [],
              },
            };
          case "GetConfigurationSetEventDestinationsCommand":
            return {
              EventDestinations: [
                {
                  Enabled: true,
                  MatchingEventTypes: ["DELIVERY", "BOUNCE", "COMPLAINT"],
                  SnsDestination: { TopicArn: sesSettings.SES_SNS_TOPIC_ARN },
                },
              ],
            };
          case "SendEmailCommand":
            sends++;
            return { MessageId: `ses-${sends}` };
          default:
            throw new Error("Unexpected command");
        }
      },
    },
    snsClient: {
      async send() {
        return {
          Attributes: {
            TopicArn: sesSettings.SES_SNS_TOPIC_ARN,
            PendingConfirmation: "false",
            Protocol: "https",
            Endpoint: "https://posta.example.com/webhooks/ses",
            RawMessageDelivery: "false",
          },
        };
      },
    },
  };
}

for (const command of ["pause", "cancel", "unsubscribe"]) {
  test(`${command} during SES diagnostics prevents stale jobs from being transmitted`, async (t) => {
    const aws = diagnosticGate();
    const s = await queueFixture({
      count: 1,
      env: sesSettings,
      sesClient: aws.sesClient,
      snsClient: aws.snsClient,
    });
    t.after(() => { aws.release(); return s.close(); });
    await s.control("simulate");
    s.store.db.prepare("UPDATE jobs SET mode='ses'").run();
    s.store.save(
      s.tenant,
      "campaigns",
      { ...s.current(), sendMode: "ses" },
      s.campaign.id,
    );
    const running = s.tick();
    await waitForBarrier(aws.started);
    if (command === "unsubscribe")
      assert.equal(
        (
          await s.request(`/api/contacts/${s.contacts[0].id}`, "PATCH", {
            status: "unsubscribed",
          })
        ).status,
        200,
      );
    else assert.equal((await s.control(command)).status, 200);
    aws.release();
    await running;
    assert.equal(aws.sends, 0);
    assert.equal(
      s.jobs()[0].status,
      command === "cancel"
        ? "cancelled"
        : command === "unsubscribe"
          ? "suppressed"
          : "queued",
    );
  });
}

test("cancel while resume checks SES cannot resurrect the cancelled campaign", async (t) => {
  const aws = diagnosticGate();
  const s = await queueFixture({
    env: sesSettings,
    sesClient: aws.sesClient,
    snsClient: aws.snsClient,
  });
  t.after(() => { aws.release(); return s.close(); });
  await s.control("simulate");
  s.store.db.prepare("UPDATE jobs SET mode='ses'").run();
  s.store.save(
    s.tenant,
    "campaigns",
    { ...s.current(), sendMode: "ses" },
    s.campaign.id,
  );
  await s.control("pause");
  const resuming = s.control("resume");
  await waitForBarrier(aws.started);
  await s.control("cancel");
  aws.release();
  assert.equal((await resuming).status, 409);
  assert.equal(s.current().status, "cancelled");
  assert.ok(s.jobs().every((j) => j.status === "cancelled"));
  assert.equal(aws.sends, 0);
});

test("ambiguous acceptance is never retried by pause/resume", async (t) => {
  let sends = 0;
  const s = await queueFixture({
    transport: {
      async sendMail(message) {
        sends++;
        if (sends === 1) throw new Error("ambiguous after acceptance");
        return {
          accepted: [message.to],
          messageId: `ok-${sends}`,
        };
      },
    },
  });
  t.after(() => s.close());
  await s.control("send");
  await s.tick();
  assert.equal(s.jobs().filter((j) => j.status === "failed").length, 1);
  assert.equal(s.current().status, "failed");
  assert.equal((await s.control("resume")).status, 409);
  await s.tick();
  assert.equal(sends, 3);
});

test("concurrent send confirmations create a single set of jobs", async (t) => {
  const aws = diagnosticGate();
  const s = await queueFixture({
    env: sesSettings,
    sesClient: aws.sesClient,
    snsClient: aws.snsClient,
  });
  t.after(() => { aws.release(); return s.close(); });
  const first = s.control("send");
  await waitForBarrier(aws.started);
  const second = s.control("send");
  aws.release();
  const results = await Promise.all([first, second]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(s.jobs().length, 3);
  assert.equal(aws.sends, 0);
});

test("editing a draft during SES validation invalidates the original send confirmation", async (t) => {
  const aws = diagnosticGate();
  const s = await queueFixture({
    env: sesSettings,
    sesClient: aws.sesClient,
    snsClient: aws.snsClient,
  });
  t.after(() => { aws.release(); return s.close(); });
  const sending = s.control("send");
  await waitForBarrier(aws.started);
  assert.equal(
    (
      await s.request(`/api/campaigns/${s.campaign.id}`, "PUT", {
        ...campaignInput,
        name: "Conteúdo mudou",
      })
    ).status,
    200,
  );
  aws.release();
  assert.equal((await sending).status, 409);
  assert.equal(s.jobs().length, 0);
  assert.equal(aws.sends, 0);
});

test("an explicit pause stays paused after reopening the persistent database", async () => {
  const directory = mkdtempSync(join(tmpdir(), "posta-paused-"));
  const dbPath = join(directory, "fixture.sqlite");
  let s;
  try {
    s = await queueFixture({ dbPath });
    await s.control("send");
    await s.control("pause");
    const before = s.current(),
      tenant = s.tenant,
      ids = s.jobs().map((j) => j.id);
    await s.close();
    s = null;
    const { createApp } = await import("./helpers/app-fixture.mjs");
    const app = createApp({
      dbPath,
      env: { NODE_ENV: "test", EMAIL_PROVIDER: "smtp", SEND_ENABLED: "false" },
    });
    try {
      await app.tick();
      assert.deepEqual(app.store.get(tenant, "campaigns", before.id), before);
      assert.deepEqual(
        app.store.db
          .prepare("SELECT id FROM jobs ORDER BY email")
          .all()
          .map((j) => j.id),
        ids,
      );
    } finally {
      app.store.db.close();
    }
  } finally {
    if (s) await s.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
