// Fixture-only composition of the real delivery logic. Neither client has a
// network fallback; the production app never imports this test-only module.
import { createDeliveryCore } from "../../server/delivery-core.mjs";
import { createEmailProvider as createDiagnostics } from "../../server/provider.mjs";

export function createSyntheticProvider(env, options = {}) {
  const unavailable = Object.freeze({ send: async () => { throw new Error("fake client required"); } });
  const diagnostics = createDiagnostics(env, { sesClient: options.sesClient || unavailable, snsClient: options.snsClient || unavailable });
  return createDeliveryCore(env, diagnostics, { sesClient: options.sesClient, transport: options.transport });
}
