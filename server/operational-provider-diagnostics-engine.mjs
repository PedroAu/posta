// Private implementation for the isolated diagnostics role. Never imported by
// the coordinator: only fixed read operations and sanitized records leave it.
import { captureProviderDiagnosticsConfig, providerDiagnosticBinding } from "./intake/provider-diagnostics-contract.mjs";
export { captureProviderDiagnosticsConfig } from "./intake/provider-diagnostics-contract.mjs";
const unavailable = () => new Error("provider diagnostics unavailable");

// Internal composition seam: the production entry constructs both readers;
// only tests supply doubles. No caller request can select either capability.
export function createProviderDiagnosticsEngine(configInput, provider, callerIdentity) {
  const config = captureProviderDiagnosticsConfig(configInput);
  if (typeof provider?.refresh !== "function" || typeof provider?.status !== "function" ||
      typeof callerIdentity !== "function") throw unavailable();
  let busy = false;
  const configuration = providerDiagnosticBinding(config);
  const testOnly = config.protocol === "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2";
  return Object.freeze({
    async refresh() {
      if (busy) throw unavailable();
      busy = true;
      try {
        const before = Date.now();
        const identity = await callerIdentity();
        const roleName = config.roleArn.slice(config.roleArn.lastIndexOf("/") + 1);
        const prefix = `arn:aws:sts::${config.accountId}:assumed-role/${roleName}/`;
        if (!identity || identity.Account !== config.accountId || typeof identity.Arn !== "string" ||
            !identity.Arn.startsWith(prefix) || !/^[A-Za-z0-9_+=,.@-]{2,64}$/.test(identity.Arn.slice(prefix.length))) throw unavailable();
        await provider.refresh();
        const status = provider.status({ email: config.ownerEmail, demo: false });
        const checkedAt = status?.diagnostics?.checkedAt;
        const checked = Date.parse(checkedAt);
        const after = Date.now();
        const account = status?.diagnostics?.account;
        if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || after < before ||
            !Number.isFinite(checked) || checked < before || checked > after || after - checked >= 60000 ||
            status.mode !== "ses" || status.sender !== config.sender || status.region !== config.region ||
            status.identity !== config.identity || status.diagnostics.error ||
            !account || !Number.isFinite(account.remaining) || account.remaining < 0 ||
            !Number.isFinite(account.maxSendRate) || account.maxSendRate < 0 ||
            typeof status.ready !== "boolean") throw unavailable();
        const testReady = config.testEnabled === true && status.testEnabled === true &&
          status.testReady === true && status.testRecipient === config.ownerEmail &&
          account.remaining >= 1 && account.maxSendRate >= 1;
        return Object.freeze({ configuration, ...(testOnly ? {testReady} : {}), checkedAt: new Date(checked).toISOString(),
          ready: status.ready && config.sendEnabled, remaining: account.remaining,
          maxSendRate: account.maxSendRate, reason: (status.ready && config.sendEnabled) || testReady ? "observed" : "provider-not-ready" });
      } catch {
        return Object.freeze({ configuration, ...(testOnly ? {testReady:false} : {}), checkedAt: null, ready: false, remaining: 0,
          maxSendRate: 0, reason: "provider-unavailable" });
      } finally { busy = false; }
    },
  });
}
