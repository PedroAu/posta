import { createOperationalProviderDiagnostics } from "../server/operational-provider-diagnostics.mjs";
import { loadProviderDiagnosticsMaterial } from "../server/intake/operational-provider-diagnostics-material.mjs";
import { loadProviderDiagnosticsServiceChannel, closeProviderDiagnosticsChannel,
  runProviderDiagnosticsRequestLoop } from "../server/intake/operational-provider-diagnostics-channel.mjs";

let channel, provider;
let stopping = false;
let stage = "material";
const stop = () => {
  stopping = true;
  if (channel) closeProviderDiagnosticsChannel(channel);
  if (provider) provider.close();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
  const material = loadProviderDiagnosticsMaterial();
  stage = "provider";
  provider = createOperationalProviderDiagnostics(material.config, material.credentials);
  stage = "channel";
  channel = loadProviderDiagnosticsServiceChannel(material.config);
  stage = "loop";
  await runProviderDiagnosticsRequestLoop(channel, provider.refresh);
} catch (error) {
  if (!stopping) { process.exitCode = 1; if (process.env.CREDENTIALS_DIRECTORY === "/run/credentials/posta-provider-diagnostics.service") process.stderr.write(`${JSON.stringify({providerDiagnosticsFailure:stage,errorType:error.name})}\n`); }
} finally { stop(); }
