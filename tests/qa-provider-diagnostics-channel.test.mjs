import test from "node:test";
import assert from "node:assert/strict";
import { providerDiagnosticBinding } from "../server/intake/provider-diagnostics-contract.mjs";
import { createProviderDiagnosticsChannelFixture, refreshProviderDiagnostics, assertFreshProviderDiagnostics, closeProviderDiagnosticsChannel } from "../server/intake/operational-provider-diagnostics-channel.mjs";
import { createProviderDiagnosticsEngine } from "../server/operational-provider-diagnostics-engine.mjs";
const id = "11111111-1111-4111-8111-111111111111";
const config = { protocol: "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1", installationId: id,
  generationId: id, epochId: id, tenantId: "tenant", sender: "mail@example.invalid",
  region: "us-east-2", accountId: "123456789012", roleArn: "arn:aws:iam::123456789012:role/ReadOnlyPosta",
  identity: "example.invalid", configurationSet: "posta-marketing",
  topicArn: "arn:aws:sns:us-east-2:123456789012:posta", subscriptionArn: `arn:aws:sns:us-east-2:123456789012:posta:${id}`,
  appUrl: "https://posta.example.invalid", ownerEmail: "owner@example.invalid", sendEnabled: true, providerMode: "ses" };


process.env.POSTA_TEST_SLICE = "1";
test("QA a refresh invalidates its previous observation immediately and concurrent calls do not corrupt it", async () => {
  let request, release, block = false, writes = 0, closed = false;
  const channel = createProviderDiagnosticsChannelFixture({ role: "coordinator", config,
    async write(value) { request = value; writes++; },
    async read() {
      if (block) await new Promise((resolve) => { release = resolve; });
      return { ...request, diagnostic: { configuration: providerDiagnosticBinding(config), checkedAt: new Date().toISOString(), ready: true, remaining: 10, maxSendRate: 1, reason: "observed" } };
    }, close() { closed = true; } });
  const first = await refreshProviderDiagnostics(channel);
  assert.equal(assertFreshProviderDiagnostics(channel, first, config), first);
  block = true;
  const pending = refreshProviderDiagnostics(channel);
  await Promise.resolve();
  assert.throws(() => assertFreshProviderDiagnostics(channel, first, config));
  await assert.rejects(refreshProviderDiagnostics(channel));
  assert.equal(writes, 2);
  assert.equal(closed, false);
  release();
  const second = await pending;
  assert.equal(assertFreshProviderDiagnostics(channel, second, config), second);
  closeProviderDiagnosticsChannel(channel);
  assert.throws(() => assertFreshProviderDiagnostics(channel, second, config));
});

test("QA role mismatch blocks all provider reads and SDK exceptions never cross diagnostics output", async () => {
  const secret = "QA_SECRET_SENTINEL_NEVER_SERIALIZE";
  for (const identity of [
    { Account: config.accountId, Arn: "arn:aws:sts::123456789012:assumed-role/ReadOnlyPostaEvil/session" },
    { Account: config.accountId, Arn: "arn:aws:sts::123456789012:assumed-role/ReadOnlyPosta/" },
    { Account: config.accountId, Arn: "arn:aws:iam::123456789012:role/ReadOnlyPosta" },
    null,
  ]) {
    let calls = 0;
    const engine = createProviderDiagnosticsEngine(config, { async refresh() { calls++; }, status() { throw Error(secret); } }, async () => identity);
    const value = await engine.refresh();
    assert.equal(calls, 0);
    assert.equal(value.ready, false);
    assert.equal(value.reason, "provider-unavailable");
    assert.equal(JSON.stringify(value).includes(secret), false);
  }
  const engine = createProviderDiagnosticsEngine(config, { async refresh() { throw Error(secret); }, status() { throw Error(secret); } }, async () => ({ Account: config.accountId, Arn: "arn:aws:sts::123456789012:assumed-role/ReadOnlyPosta/session" }));
  const value = await engine.refresh();
  assert.equal(value.checkedAt, null);
  assert.equal(value.ready, false);
  assert.equal(JSON.stringify(value).includes(secret), false);
  assert.deepEqual(Object.keys(value).sort(), ["checkedAt", "configuration", "maxSendRate", "ready", "reason", "remaining"]);
});
