import test from "node:test";
import assert from "node:assert/strict";
import { createEmailProvider } from "../server/provider.mjs";
import { createProviderDiagnosticsEngine, captureProviderDiagnosticsConfig } from "../server/operational-provider-diagnostics-engine.mjs";
import { createOperationalProviderDiagnostics } from "../server/operational-provider-diagnostics.mjs";

import { buildProviderDiagnosticsReadOnlyPolicy } from "../scripts/provider-diagnostics-policy.mjs";

const id = "11111111-1111-4111-8111-111111111111";
const config = { protocol: "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1", installationId: id,
  generationId: id, epochId: id, tenantId: "tenant", sender: "mail@example.invalid",
  region: "us-east-2", accountId: "123456789012", roleArn: "arn:aws:iam::123456789012:role/ReadOnlyPosta",
  identity: "example.invalid", configurationSet: "posta-marketing",
  topicArn: "arn:aws:sns:us-east-2:123456789012:posta", subscriptionArn: `arn:aws:sns:us-east-2:123456789012:posta:${id}`,
  appUrl: "https://posta.example.invalid", ownerEmail: "owner@example.invalid", sendEnabled: true, providerMode: "ses" };
const identity = { Account: config.accountId, Arn: "arn:aws:sts::123456789012:assumed-role/ReadOnlyPosta/session" };
function fixture({ accountIdentity = identity, dkim = true, credentialError = false, policy = config } = {}) {
  const calls = [];
  const client = { async send(command) {
    const name = command.constructor.name;
    calls.push(name);
    if (credentialError) throw Object.assign(new Error("secret credential detail"), { name: "ExpiredTokenException" });
    if (name === "GetAccountCommand") return { SendingEnabled: true, ProductionAccessEnabled: true,
      SendQuota: { Max24HourSend: 1000, SentLast24Hours: 10, MaxSendRate: 10 } };
    if (name === "GetEmailIdentityCommand") return { VerifiedForSendingStatus: true,
      DkimAttributes: { Status: dkim ? "SUCCESS" : "FAILED", SigningEnabled: dkim } };
    if (name === "GetConfigurationSetEventDestinationsCommand") return { EventDestinations: [{ Enabled: true,
      SnsDestination: { TopicArn: config.topicArn }, MatchingEventTypes: ["DELIVERY", "BOUNCE", "COMPLAINT"] }] };
    if (name === "GetSubscriptionAttributesCommand") return { Attributes: { PendingConfirmation: "false",
      TopicArn: config.topicArn, Protocol: "https", Endpoint: config.appUrl + "/webhooks/ses", RawMessageDelivery: "false" } };
    throw new Error("unexpected command");
  } };
  const provider = createEmailProvider({ EMAIL_PROVIDER: "ses", AWS_REGION: config.region,
    VERIFIED_SENDER_EMAIL: config.sender, SES_IDENTITY: config.identity, SES_OWNER_EMAIL: config.ownerEmail,
    APP_URL: config.appUrl, SEND_ENABLED: String(policy.sendEnabled), TEST_SEND_ENABLED: String(policy.testEnabled === true), SES_CONFIGURATION_SET: config.configurationSet,
    SES_SNS_TOPIC_ARN: config.topicArn, SES_SNS_SUBSCRIPTION_ARN: config.subscriptionArn },
    { sesClient: client, snsClient: client });
  return { calls, engine: createProviderDiagnosticsEngine(policy, provider, async () => accountIdentity) };
}

test("isolated diagnostic reuses all four fixed read commands and returns only sanitized configuration/quota", async () => {
  const { engine, calls } = fixture();
  const value = await engine.refresh();
  assert.equal(value.ready, true);
  assert.equal(value.remaining, 990);
  assert.equal(value.maxSendRate, 10);
  assert.equal(value.configuration.accountId, config.accountId);
  assert.deepEqual(calls, ["GetAccountCommand", "GetEmailIdentityCommand", "GetConfigurationSetEventDestinationsCommand", "GetSubscriptionAttributesCommand"]);
  assert.deepEqual(Object.keys(engine), ["refresh"]);
  assert.equal(JSON.stringify(value).includes("secret"), false);
});

test("wrong AWS account or role blocks before SES reads", async () => {
  for (const accountIdentity of [{ ...identity, Account: "999999999999" }, { ...identity, Arn: identity.Arn.replace("ReadOnlyPosta", "Other") }]) {
    const { engine, calls } = fixture({ accountIdentity });
    const value = await engine.refresh();
    assert.equal(value.ready, false); assert.equal(value.checkedAt, null);
    assert.deepEqual(calls, []);
  }
});

test("expired credentials and negative provider checks never become readiness", async () => {
  for (const options of [{ credentialError: true }, { dkim: false }]) {
    const value = await fixture(options).engine.refresh();
    assert.equal(value.ready, false);
    assert.equal(JSON.stringify(value).includes("secret credential"), false);
  }
});

test("future/stale checks and invalid quota remain unavailable", async () => {
  for (const mutation of ["future", "stale", "quota"]) {
    const provider = { async refresh() {}, status() { return { mode: "ses", sender: config.sender,
      region: config.region, identity: config.identity, ready: true, diagnostics: { error: "",
        checkedAt: new Date(Date.now() + (mutation === "future" ? 60000 : mutation === "stale" ? -60001 : 0)).toISOString(),
        account: { remaining: mutation === "quota" ? NaN : 10, maxSendRate: 1 } } }; } };
    const result = await createProviderDiagnosticsEngine(config, provider, async () => identity).refresh();
    assert.equal(result.ready, false);
    assert.equal(result.reason, "provider-unavailable");
  }
});

test("configuration rejects accessors, coercion, arbitrary endpoint and cross-account SNS", () => {
  let touched = false;
  const getter = { ...config }; Object.defineProperty(getter, "region", { get() { touched = true; return "us-east-2"; } });
  for (const value of [getter, { ...config, endpoint: "https://other.invalid" },
    { ...config, installationId: { toString() { touched = true; return id; } } },
    { ...config, appUrl: { toString() { touched = true; return config.appUrl; } } },
    { ...config, topicArn: config.topicArn.replace("123456789012", "999999999999") }]) assert.throws(() => captureProviderDiagnosticsConfig(value));
  assert.equal(touched, false);
});

test("diagnostics accepts the same text installation and generation identities as the main anchor", () => {
  const value = captureProviderDiagnosticsConfig({...config, installationId:"install-v2", generationId:"generation-v2", epochId:"epoch-v2"});
  assert.equal(value.installationId,"install-v2");
  for (const key of ["installationId","generationId","epochId"])
    assert.throws(() => captureProviderDiagnosticsConfig({...config,[key]:"not:main-compatible"}));
});

test("runtime factory rejects long-term/expired keys and cannot accept a caller transport", () => {
  const temporary = { accessKeyId: "ASIA" + "A".repeat(16), secretAccessKey: "A".repeat(40),
    sessionToken: "syntheticToken", expiration: new Date(Date.now() + 60000).toISOString() };
  assert.throws(() => createOperationalProviderDiagnostics(config, { ...temporary, accessKeyId: "AKIA" + "A".repeat(16) }));
  assert.throws(() => createOperationalProviderDiagnostics(config, { ...temporary, expiration: "2000-01-01T00:00:00.000Z" }));
  assert.throws(() => createOperationalProviderDiagnostics(config, temporary, { transport: {} }));
  const runtime = createOperationalProviderDiagnostics(config, temporary);
  assert.deepEqual(Object.keys(runtime), ["refresh", "close"]);
  runtime.close(); assert.throws(() => runtime.refresh());
});


test("candidate IAM policy contains fixed reads, bound resources and explicit transmission denial", () => {
  const value = buildProviderDiagnosticsReadOnlyPolicy(config);
  const allow = value.Statement.filter((item) => item.Effect === "Allow");
  assert.deepEqual(allow.map((item) => item.Action), ["ses:GetAccount", "ses:GetEmailIdentity", "ses:GetConfigurationSetEventDestinations", "sns:GetSubscriptionAttributes", "sts:GetCallerIdentity"]);
  assert.equal(allow[3].Resource, config.topicArn);
  assert.ok(allow.every((item) => item.Condition.StringEquals["aws:RequestedRegion"] === config.region));
  assert.deepEqual(value.Statement.find((item) => item.Sid === "DenyTransmission").Action, ["ses:Send*", "sns:Publish", "sns:PublishBatch"]);
  assert.deepEqual(value.Statement.find((item) => item.NotAction).NotAction, allow.map((item) => item.Action));
});


test('independent owner diagnostic cannot authorize a campaign or reuse a V1 policy',async () => {
  const policy = {...config, protocol:'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2',sendEnabled:false,testEnabled:true};
  for (const bad of [{...config,testEnabled:true},{...policy,sendEnabled:true},{...policy,testEnabled:'true'}]) {
    assert.throws(()=>captureProviderDiagnosticsConfig(bad));
  }
  for (const [options,allowed] of [[{policy},true],[{policy,dkim:false},false],
    [{policy,credentialError:true},false],[{policy:{...policy,testEnabled:false}},false]]) {
    const {engine,calls} = fixture(options);
    const result = await engine.refresh();
    assert.equal(result.testReady,allowed);
    assert.equal(result.ready,false);
    assert.equal(calls.includes('SendEmailCommand'),false);
  }
});
