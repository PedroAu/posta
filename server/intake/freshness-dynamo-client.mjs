// Candidate runtime transport, not a trust anchor or operational composition.
// This factory constructs its SDK client privately; it cannot receive a client,
// handler, retry strategy, credentials or endpoint through configuration.
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { types } from "node:util";
import { createFreshnessDynamoClientCore } from "./freshness-dynamo-client-core.mjs";
import { singleAttemptRetryStrategy } from "./single-attempt-retry.mjs";
export { singleAttemptRetryStrategy } from "./single-attempt-retry.mjs";

// The SDK retry middleware accepts this strategy interface. It invokes the
// next handler once. Timeout/close cannot prove that a request did not land.
// This is an internal JS export, not a sandbox against privileged code.
function options(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error("invalid authority configuration");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(descriptors);
  if (keys.length !== 3 || keys.some((key) => typeof key !== "string" || !["identity", "region", "timeoutMs"].includes(key) || !("value" in descriptors[key]))) throw new Error("invalid authority configuration");
  const region = descriptors.region.value;
  if (typeof region !== "string" || !/^[a-z0-9-]{3,32}$/.test(region)) throw new Error("invalid authority configuration");
  return { identity: descriptors.identity.value, region, timeoutMs: descriptors.timeoutMs.value };
}

/** Does not perform network I/O until a method is invoked. This candidate lacks
 * independently attested identity and host fence; it must not grant ACK/clean. */
export function createFreshnessDynamoClient(config) {
  const { identity, region, timeoutMs } = options(config);
  const client = new DynamoDBClient({ region, maxAttempts: 1, retryStrategy: singleAttemptRetryStrategy, ignoreConfiguredEndpointUrls: true });
  const core = createFreshnessDynamoClientCore({ client, identity, timeoutMs });
  return Object.freeze({
    reserve: core.reserve,
    confirm: core.confirm,
    claimCancellation: core.claimCancellation,
    finalizeCancellation: core.finalizeCancellation,
    installRecoveryBarrier: core.installRecoveryBarrier,
    observe: core.observe,
    discoverPrepared: core.discoverPrepared,
    close() { core.close(); client.destroy(); },
  });
}
