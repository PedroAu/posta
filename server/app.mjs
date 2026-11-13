import { createAppCore } from "./app-core.mjs";
import { createEmailProvider } from "./provider.mjs";
import { types } from "node:util";

// This composition has no injectable guard or transport. SES/SMTP remain
// unavailable until a separately reviewed operational fence exists.
function closedSendGuard() {
  throw Object.assign(new Error("Envio indisponível: controles operacionais ainda não comprovados."), { status: 503 });
}

function dataProperties(object) {
  if (!object || typeof object !== "object" || Array.isArray(object) || types.isProxy(object) || ![Object.prototype, null].includes(Object.getPrototypeOf(object))) throw new Error("Opções inválidas.");
  const descriptors = Object.getOwnPropertyDescriptors(object);
  if (Reflect.ownKeys(descriptors).some((key) => typeof key !== "string" || !("value" in descriptors[key]))) throw new Error("Opções inválidas.");
  return descriptors;
}

// Shared by both entrypoint and factory, before acquiring a fence, opening a
// database or creating a store. Current implementation has no host authority;
// production must remain unavailable until the full bootstrap is reviewed.
export function assertProductionBootstrapAvailable(selectedMode) {
  if (process.env.NODE_ENV === "production" || selectedMode === "production") {
    throw new Error("Bootstrap de produção indisponível: identidade, schema e autoridade ainda não comprovados.");
  }
}

export function createApp(options = {}) {
  const top = dataProperties(options);
  if (Object.keys(top).some((key) => !["dbPath", "env"].includes(key))) throw new Error("Opção não reconhecida.");
  if (top.dbPath && (typeof top.dbPath.value !== "string" || !top.dbPath.value)) throw new Error("Banco inválido.");
  let env;
  if (top.env) {
    const values = dataProperties(top.env.value);
    if (Object.entries(values).some(([key, descriptor]) => !/^[A-Z_][A-Z0-9_]*$/.test(key) || typeof descriptor.value !== "string")) throw new Error("Ambiente inválido.");
    env = Object.fromEntries(Object.entries(values).map(([key, descriptor]) => [key, descriptor.value]));
  }
  // No host identity, file-stability authority or fence has yet been verified.
  // Until that bootstrap exists, production must stop before createAppCore can
  // open/create the database, including when a caller attempts an env override.
  assertProductionBootstrapAvailable(env?.NODE_ENV);
  const safeOptions = { ...(top.dbPath ? { dbPath: top.dbPath.value } : {}), ...(env ? { env } : {}) };
  return createAppCore(safeOptions, {
    createProvider: (configuration) => {
      const diagnostics = createEmailProvider(configuration);
      return Object.freeze({
        ...diagnostics,
        status: (user) => ({ ...diagnostics.status(user), ready: false, testEnabled: false, testReady: false }),
      });
    },
    assertSendingAllowed: closedSendGuard,
  });
}
