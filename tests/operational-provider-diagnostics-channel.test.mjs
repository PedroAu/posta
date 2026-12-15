import test from "node:test";
import assert from "node:assert/strict";
import { providerDiagnosticBinding } from "../server/intake/provider-diagnostics-contract.mjs";
import { createProviderDiagnosticsChannelFixture, refreshProviderDiagnostics, assertFreshProviderDiagnostics, assertFreshOwnerTestDiagnostics,
  runProviderDiagnosticsRequestLoop, closeProviderDiagnosticsChannel,
  decodeProviderDiagnosticsFrame, encodeProviderDiagnosticsFrame,
  loadProviderDiagnosticsCoordinatorChannel } from "../server/intake/operational-provider-diagnostics-channel.mjs";
const id = "11111111-1111-4111-8111-111111111111";
const config = { protocol: "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V1", installationId: id,
  generationId: id, epochId: id, tenantId: "tenant", sender: "mail@example.invalid",
  region: "us-east-2", accountId: "123456789012", roleArn: "arn:aws:iam::123456789012:role/ReadOnlyPosta",
  identity: "example.invalid", configurationSet: "posta-marketing",
  topicArn: "arn:aws:sns:us-east-2:123456789012:posta", subscriptionArn: `arn:aws:sns:us-east-2:123456789012:posta:${id}`,
  appUrl: "https://posta.example.invalid", ownerEmail: "owner@example.invalid", sendEnabled: true, providerMode: "ses" };

process.env.POSTA_TEST_SLICE = "1";
function fixture(mutate = (value) => value) {
  let request, closed = false;
  const channel = createProviderDiagnosticsChannelFixture({ role: "coordinator", config,
    async write(value) { request = value; },
    async read() { return mutate({ ...request, diagnostic: { configuration: providerDiagnosticBinding(config),
      checkedAt: new Date().toISOString(), ready: true, remaining: 12, maxSendRate: 1, reason: "observed" } }); },
    close() { closed = true; } });
  return { channel, closed: () => closed };
}
test("diagnostic channel binds live observation to exact configuration and rejects clones or old channel", async () => {
  const f = fixture();
  const observed = await refreshProviderDiagnostics(f.channel);
  assert.equal(assertFreshProviderDiagnostics(f.channel, observed, config).remaining, 12);
  assert.throws(() => assertFreshProviderDiagnostics(f.channel, { ...observed }, config));
  assert.throws(() => assertFreshProviderDiagnostics(f.channel, observed, { ...config, generationId: "22222222-2222-4222-8222-222222222222" }));
  await refreshProviderDiagnostics(f.channel);
  assert.throws(() => assertFreshProviderDiagnostics(f.channel, observed, config));
  closeProviderDiagnosticsChannel(f.channel);
  assert.throws(() => assertFreshProviderDiagnostics(f.channel, observed, config));
});
test("diagnostic channel rejects swapped identity, replay, wrong request, stale/future and malformed quota", async () => {
  for (const mutate of [
    (v) => ({ ...v, sequence: v.sequence + 1 }),
    (v) => ({ ...v, requestId: "a".repeat(32) }),
    (v) => ({ ...v, operation: "send" }),
    (v) => ({ ...v, diagnostic: { ...v.diagnostic, configuration: { ...v.diagnostic.configuration, accountId: "999999999999" } } }),
    (v) => ({ ...v, diagnostic: { ...v.diagnostic, checkedAt: new Date(Date.now() + 60000).toISOString() } }),
    (v) => ({ ...v, diagnostic: { ...v.diagnostic, checkedAt: new Date(Date.now() - 60000).toISOString() } }),
    (v) => ({ ...v, diagnostic: { ...v.diagnostic, remaining: Infinity } }),
    (v) => ({ ...v, diagnostic: { ...v.diagnostic, ready: true, reason: "provider-unavailable" } }),
    (v) => ({ ...v, diagnostic: { ...v.diagnostic, credential: "forbidden" } }),
  ]) {
    const f = fixture(mutate);
    await assert.rejects(refreshProviderDiagnostics(f.channel), /unavailable/);
    assert.equal(f.closed(), true);
    await assert.rejects(refreshProviderDiagnostics(f.channel));
  }
});
test("unavailable diagnostic preserves channel but cannot authorize work", async () => {
  const f = fixture((v) => ({ ...v, diagnostic: { ...v.diagnostic, checkedAt: null, ready: false,
    remaining: 0, maxSendRate: 0, reason: "provider-unavailable" } }));
  const observed = await refreshProviderDiagnostics(f.channel);
  assert.equal(f.closed(), false);
  assert.throws(() => assertFreshProviderDiagnostics(f.channel, observed, config));
});
test("diagnostic service rejects arbitrary operation and replay before its read-only engine", async () => {
  for (const extra of [{ operation: "send" }, { sequence: 2 }, { endpoint: "https://other.invalid" }]) {
    let called = false, closed = false;
    const channel = createProviderDiagnosticsChannelFixture({ role: "provider-diagnostics", config,
      async read() { return { protocol: "POSTA_PROVIDER_DIAGNOSTICS_V1", sequence: 1,
        requestId: "a".repeat(32), operation: "refresh", ...extra }; },
      async write() {}, close() { closed = true; } });
    await assert.rejects(runProviderDiagnosticsRequestLoop(channel, () => { called = true; }));
    assert.equal(called, false); assert.equal(closed, true);
  }
});
test("diagnostic codec rejects duplicate keys and multiple or noncanonical frames; production loading is fixed", () => {
  const value = { sequence: 1, operation: "refresh" };
  assert.deepEqual({ ...decodeProviderDiagnosticsFrame(encodeProviderDiagnosticsFrame(value, 1024), 1024) }, value);
  for (const input of ['{"x":1,"x":2}\n', '{}\n{}\n', '{ "x":1}\n', '{}'])
    assert.throws(() => decodeProviderDiagnosticsFrame(Buffer.from(input), 1024));
  assert.throws(() => loadProviderDiagnosticsCoordinatorChannel(config));
});


test('test-only channel refuses a cloned observation, false quota, missing grant or campaign use',async () => {
  const policy = {...config,protocol:'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2',sendEnabled:false,testEnabled:true};
  for (const mutation of [null,{ready:true},{remaining:0},{maxSendRate:0},{testReady:false}]) {
    let request;
    const channel = createProviderDiagnosticsChannelFixture({role:'coordinator',config:policy,
      async write(value) {request=value;},
      async read() {return {...request,diagnostic:{configuration:providerDiagnosticBinding(policy),
        checkedAt:new Date().toISOString(),ready:false,testReady:true,remaining:1,maxSendRate:1,reason:'observed',...mutation}};},
      close(){}});
    try {
      if (mutation) {await assert.rejects(refreshProviderDiagnostics(channel));continue;}
      const observed = await refreshProviderDiagnostics(channel);
      assert.equal(assertFreshOwnerTestDiagnostics(channel,observed,policy),observed);
      assert.throws(()=>assertFreshProviderDiagnostics(channel,observed,policy));
      assert.throws(()=>assertFreshOwnerTestDiagnostics(channel,{...observed},policy));
      assert.throws(()=>assertFreshOwnerTestDiagnostics(channel,observed,config));
    } finally {closeProviderDiagnosticsChannel(channel);}
  }
});
