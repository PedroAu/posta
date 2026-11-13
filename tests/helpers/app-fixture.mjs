// Test-only composition of the same application core. This file is excluded
// from the runtime image and cannot be selected by runtime configuration.
import { createAppCore } from "../../server/app-core.mjs";
import { createSyntheticProvider } from "./synthetic-provider.mjs";

export function createApp(options = {}) {
  return createAppCore(options, { createProvider: createSyntheticProvider, assertSendingAllowed: () => {} });
}
