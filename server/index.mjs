import "dotenv/config";
import { assertProductionBootstrapAvailable, createApp } from "./app.mjs";
import { acquireMaintenanceFence } from "./maintenance-fence.mjs";
// The authority required for production bootstrap is not implemented yet.
// Refuse before the optional legacy fence can create/open its lock file.
assertProductionBootstrapAvailable();
// Opt-in until every deployment entry point and external writer is controlled.
// Requiring the guard without a configured private directory fails closed.
if (process.env.POSTA_FENCE_REQUIRED && !["true", "false"].includes(process.env.POSTA_FENCE_REQUIRED)) {
  throw new Error("Configuração de fencing inválida.");
}
if (process.env.POSTA_FENCE_REQUIRED === "true" && !process.env.POSTA_FENCE_DIR) {
  throw new Error("Fencing obrigatório sem diretório configurado.");
}
if (process.env.POSTA_FENCE_DIR) acquireMaintenanceFence(process.env.POSTA_FENCE_DIR);
const { app, tick, startedInMaintenance } = createApp(); // One persistent worker processes local, SMTP and SES queues.
const port = Number(process.env.PORT || 4311);
const bindHost = process.env.BIND_HOST || "127.0.0.1";
app.listen(port, bindHost, () =>
  console.log(`Posta API: http://${bindHost}:${port}`),
);
const timer = startedInMaintenance ? null : setInterval(
  () => tick().catch(() => console.error("Fila temporariamente indisponível")),
  2000,
);
timer?.unref();
