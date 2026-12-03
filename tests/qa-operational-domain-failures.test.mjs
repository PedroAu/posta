import assert from "node:assert/strict";
import test from "node:test";
import {
  createOperationalDomainChannelFixture,
  requestOperationalDomainOperation,
  runOperationalDomainRequestLoop,
} from "../server/intake/operational-domain-channel.mjs";
import { domainChannelPair } from "./helpers/domain-channel-pair.mjs";

const request = {
  operation: "consent.inspect",
  operationId: "11111111-1111-4111-8111-111111111111",
  session: "private-session-never-echo",
  payload: { contact: "c" },
};
const fixtureEnv = (t) => {
  const previous = process.env.POSTA_TEST_SLICE;
  process.env.POSTA_TEST_SLICE = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.POSTA_TEST_SLICE;
    else process.env.POSTA_TEST_SLICE = previous;
  });
};
const response = (sequence) => ({
  protocol: "POSTA_DOMAIN_OPERATION_V1", sequence,
  operationId: request.operationId, status: 200,
  result: { operationId: request.operationId, state: "absent" },
});

test("QA domain authorization errors are sanitized and preserve next request", async (t) => {
  fixtureEnv(t);
  const pair = domainChannelPair();
  let index = 0;
  const statuses = [400, 401, 403, 404, 409];
  const loop = runOperationalDomainRequestLoop(pair.coordinator, async () => {
    if (index < statuses.length) {
      throw Object.assign(new Error(request.session), { status: statuses[index++] });
    }
    return { operationId: request.operationId, state: "absent" };
  }).catch((error) => error);
  try {
    for (const status of statuses) {
      const value = await requestOperationalDomainOperation(pair.application, request);
      assert.equal(value.status, status);
      assert.doesNotMatch(JSON.stringify(value), /private-session/);
    }
    assert.equal((await requestOperationalDomainOperation(pair.application, request)).status, 200);
  } finally { pair.close(); await loop; }
});

test("QA uncertain read after request never retransmits and permanently retires channel", async (t) => {
  fixtureEnv(t);
  let writes = 0, closes = 0;
  const channel = createOperationalDomainChannelFixture({
    role: "application", async write() { writes += 1; },
    async read() { throw new Error("response lost after possible commit"); },
    close() { closes += 1; },
  });
  await assert.rejects(requestOperationalDomainOperation(channel, request), /unavailable/);
  await assert.rejects(requestOperationalDomainOperation(channel, request), /unavailable/);
  assert.equal(writes, 1);
  assert.equal(closes, 1);
});

test("QA concurrent direct request is refused without corrupting the in-flight sequence", async (t) => {
  fixtureEnv(t);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let writes = 0, reads = 0, closes = 0;
  const channel = createOperationalDomainChannelFixture({
    role: "application", async write() { writes += 1; },
    async read() { reads += 1; if (reads === 1) await gate; return response(reads); },
    close() { closes += 1; },
  });
  const first = requestOperationalDomainOperation(channel, request);
  await assert.rejects(requestOperationalDomainOperation(channel, request), /unavailable/);
  release();
  assert.equal((await first).status, 200);
  assert.equal((await requestOperationalDomainOperation(channel, request)).status, 200);
  assert.equal(writes, 2);
  assert.equal(closes, 0);
});

test("QA uncertain domain error closes both sides and never handles a later operation", async (t) => {
  fixtureEnv(t);
  const pair = domainChannelPair();
  let handled = 0;
  const loop = runOperationalDomainRequestLoop(pair.coordinator, async () => {
    handled += 1;
    throw new Error(request.session);
  }).catch((error) => error);
  const value = await requestOperationalDomainOperation(pair.application, request);
  assert.equal(value.status, 503);
  assert.doesNotMatch(JSON.stringify(value), /private-session/);
  await assert.rejects(requestOperationalDomainOperation(pair.application, request), /unavailable/);
  await loop;
  assert.equal(handled, 1);
});
