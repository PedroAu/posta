import {effectiveCampaign,saveCampaignRuntimeStatus} from './campaign-runtime-status.mjs';
import { supportedApplicationSchema } from "./supported-application-schema.mjs";
import { DatabaseSync } from "node:sqlite";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID, randomBytes } from "node:crypto";
import { CURRENT_SCHEMA_SQL } from "./migrations/0001-current-schema.mjs";
import { acquireOperation } from "./maintenance.mjs";
import { inspectDatabase, loadMigrations } from "./migrations/runner.mjs";
import { assertMainOnly, guardValidatedConnection } from "./validated-connection.mjs";
export function createStore(path, { containStartup = false } = {}) {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Create a new database with private permissions before SQLite opens it.
    // Existing files and directories are deliberately not chmod'ed here.
    try { closeSync(openSync(path, "ax", 0o600)); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
  }
  const db = new DatabaseSync(path);
  // Set the busy handler before catalogue reads and schema setup: another
  // process may already be committing when this connection is opened.
  db.exec("PRAGMA busy_timeout=5000; PRAGMA recursive_triggers=ON");
  const hasMeta = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'").get();
  let startupRelease = containStartup && hasMeta ? acquireOperation(db, "startup") : null;
  const mayInitialize = !containStartup || !hasMeta || !!startupRelease;
  if (mayInitialize) db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;${CURRENT_SCHEMA_SQL}`);
  else db.exec("PRAGMA foreign_keys=ON");
  if (containStartup && !hasMeta) startupRelease = acquireOperation(db, "startup");
  if ((!containStartup || startupRelease) && !db.prepare("SELECT value FROM meta WHERE key=?").get("signing_key"))
    // A second opener may have created the same key after our lookup.
    // Keep that key instead of failing startup or replacing it.
    db.prepare("INSERT INTO meta VALUES(?,?) ON CONFLICT(key) DO NOTHING").run(
      "signing_key",
      randomBytes(32).toString("hex"),
    );
  return storeFromOpenConnection(db, startupRelease);
}

// Internal construction for a connection already opened by a trusted bootstrap.
// This performs no schema setup, credential generation, lease acquisition, or
// migration. File identity and exclusive access must remain protected by the
// caller; neither a valid SQLite catalogue nor an open handle proves fencing.
async function inspectConnectionForV2(db) {
  if (!db || typeof db.isTransaction !== "boolean" || db.isTransaction || typeof db.exec !== "function" || typeof db.prepare !== "function") throw new Error("Conexão de bootstrap indisponível.");
  const migrations = await loadMigrations();
  // Loading the catalogue is asynchronous: a trusted owner may have started a
  // transaction while it was loading. Never change its PRAGMAs or roll it back.
  if (typeof db.isTransaction !== "boolean" || db.isTransaction) throw new Error("Conexão de bootstrap indisponível.");
  assertMainOnly(db);
  const priorQueryOnly = db.prepare("PRAGMA query_only").get().query_only;
  let started = false;
  let queryOnlyChanged = false;
  try {
    db.exec("PRAGMA query_only=ON");
    queryOnlyChanged = true;
    db.exec("BEGIN");
    started = true;
    const state = inspectDatabase(db, migrations, {});
    if (!supportedApplicationSchema(state)) throw new Error("Catálogo incompatível.");
    assertMainOnly(db);
    // Counter triggers must observe implicit REPLACE deletes on every writer.
    if (["0012","0013","0014", "0015", "0016", "0017", "0018"].includes(state.schemaVersion)) db.exec("PRAGMA recursive_triggers=ON");
    db.exec("COMMIT");
    started = false;
  } catch {
    if (started) { try { db.exec("ROLLBACK"); } catch {} }
    throw new Error("Catálogo de bootstrap indisponível.");
  } finally {
    if (queryOnlyChanged) db.exec(`PRAGMA query_only=${priorQueryOnly === 1 ? "ON" : "OFF"}`);
  }
}

export async function createStoreFromValidatedConnection(db) {
  await inspectConnectionForV2(db);
  // Do not create a legacy startup lease here. The eventual bootstrap must
  // acquire the V2 startup lease under a separately proven host authority.
  return storeFromOpenConnection(guardValidatedConnection(db), null);
}

function storeFromOpenConnection(db, startupRelease) {
  const list = (tenant, kind) =>
    db
      .prepare(
        "SELECT id,data,created FROM entities WHERE tenant=? AND kind=? ORDER BY created DESC",
      )
      .all(tenant, kind)
      .map((r) => {const data={...JSON.parse(r.data),id:r.id,created:r.created};return kind==='campaigns'?effectiveCampaign(db,tenant,r.id,data):data;});
  const get = (tenant, kind, id) => list(tenant, kind).find((x) => x.id === id);
  const save = (tenant, kind, data, id = randomUUID()) => {
    const created = new Date().toISOString();
    if(kind==='campaigns'){const prior=get(tenant,kind,id);if(prior&&saveCampaignRuntimeStatus(db,tenant,id,prior,data))return get(tenant,kind,id);}
    db.prepare(
      "INSERT INTO entities VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data WHERE entities.tenant=excluded.tenant AND entities.kind=excluded.kind",
    ).run(id, tenant, kind, JSON.stringify(data), created);
    return get(tenant, kind, id);
  };
  const contacts = (tenant) =>
    db
      .prepare("SELECT * FROM contacts WHERE tenant=? ORDER BY created DESC")
      .all(tenant)
      .map((c) => ({ ...c, consent: !!c.consent }));
  const insertedContact = db.prepare(
    "SELECT * FROM contacts WHERE tenant=? AND id=?",
  );
  function addContact(tenant, data) {
    // Keep suppression effects and insertion together even when an import
    // catches a duplicate and continues in its surrounding transaction.
    const savepoint = `posta_contact_${randomUUID().replaceAll('-', '')}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
    const suppressed = !!db
      .prepare("SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE")
      .get(tenant, data.email);
    const status = suppressed ? "unsubscribed" : data.status;
    if (status === "unsubscribed") suppress(tenant, data.email);
    const id = randomUUID();
    db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run(
      id,
      tenant,
      data.email,
      data.name,
      data.tag,
      status,
      data.consent ? 1 : 0,
      data.source,
      new Date().toISOString(),
    );
    const contact = insertedContact.get(tenant, id);
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    return { ...contact, consent: !!contact.consent };
    } catch (error) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`); }
      catch { throw new Error('Inclusão de contato exige reconciliação.'); }
      throw error;
    }
  }
  function suppress(tenant, email) {
    // A savepoint also works inside the event and contact transactions. A
    // failed contact/job update must not leave only part of the suppression.
    const savepoint = `posta_suppress_${randomUUID().replaceAll('-', '')}`;
    db.exec(`SAVEPOINT ${savepoint}`);
    try {
    db.prepare("INSERT OR IGNORE INTO suppressions(tenant,email,created) SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE)").run(
      tenant,
      email,
      new Date().toISOString(),
      tenant,
      email,
    );
    db.prepare(
      "UPDATE contacts SET status='unsubscribed' WHERE tenant=? AND email=? COLLATE NOCASE",
    ).run(tenant, email);
    db.prepare(
      "UPDATE jobs SET status='suppressed' WHERE tenant=? AND email=? COLLATE NOCASE AND status IN ('queued','staged')",
    ).run(tenant, email);
    db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    } catch (error) {
      try { db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`); }
      catch { throw new Error('Supressão exige reconciliação.'); }
      throw error;
    }
  }
  return { db, list, get, save, contacts, addContact, suppress, startupRelease };
}
export function seedDemo(store, userName = "Pedro") {
  const { db, save, addContact } = store;
  const tenant = randomUUID(),
    user = randomUUID();
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(
    tenant,
    "Meu workspace",
    1,
    JSON.stringify({
      company: "Estúdio Aurora",
      address: "Rua Exemplo, 100 · São Paulo, SP",
      senderName: "Estúdio Aurora",
      senderEmail: "novidades@example.com",
      replyTo: "contato@example.com",
    }),
  );
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(
    user,
    tenant,
    `${user}@demo.local`,
    userName,
    "!",
  );
  const names = [
    "Ana Martins",
    "Bruno Lima",
    "Camila Santos",
    "Daniel Costa",
    "Ester Almeida",
    "Fernanda Rocha",
    "Gabriel Souza",
    "Helena Dias",
    "Isabela Ferreira",
    "João Oliveira",
    "Larissa Melo",
    "Marcos Silva",
  ];
  names.forEach((name, i) =>
    addContact(tenant, {
      name,
      email: `contato${i + 1}@example.com`,
      tag: ["Newsletter", "Clientes", "Novos contatos"][i % 3],
      status: i === 10 ? "unsubscribed" : "subscribed",
      consent: true,
      source: "Dados demonstrativos",
    }),
  );
  ["Newsletter", "Clientes", "Novos contatos"].forEach((tag) =>
    save(tenant, "segments", { name: tag, tag }),
  );
  const blocks = [
    {
      id: randomUUID(),
      type: "heading",
      content: "Boas ideias merecem ser compartilhadas.",
      url: "",
      color: "#45354d",
    },
    {
      id: randomUUID(),
      type: "text",
      content:
        "Olá, {{nome}}!\n\nUma seleção de novidades, histórias e inspiração para deixar sua semana mais interessante. Vamos descobrir o que vem por aí?",
      url: "",
      color: "#45354d",
    },
    {
      id: randomUUID(),
      type: "button",
      content: "Conheça as novidades",
      url: "https://example.com",
      color: "#45354d",
    },
  ];
  [
    "Boas-vindas",
    "Newsletter editorial",
    "Lançamento de produto",
    "Convite especial",
  ].forEach((name, i) =>
    save(tenant, "templates", {
      name,
      category: ["Relacionamento", "Newsletter", "Vendas", "Eventos"][i],
      accent: ["#d9efcf", "#e7daee", "#f6dab9", "#d7e6f1"][i],
      blocks:
        i === 0 ? blocks : blocks.map((b) => ({ ...b, id: randomUUID() })),
    }),
  );
  const seeds = [
    [
      "Sua dose de inspiração de outubro",
      "sent",
      8420,
      43.8,
      6.2,
      "Newsletter",
    ],
    ["Chegaram novidades por aqui", "sent", 6250, 39.4, 5.7, "Clientes"],
    ["Um convite para se conectar", "draft", 0, 0, 0, "Novos contatos"],
    ["A próxima boa ideia começa aqui", "draft", 0, 0, 0, "Newsletter"],
    ["Bem-vindo ao nosso universo", "sent", 3180, 52.1, 8.4, "Novos contatos"],
  ];
  seeds.forEach(([name, status, sent, opens, clicks, segment], i) =>
    save(tenant, "campaigns", {
      name,
      subject: name,
      preheader: "Descubra o que preparamos para você.",
      senderName: "Estúdio Aurora",
      senderEmail: "novidades@example.com",
      replyTo: "contato@example.com",
      segment,
      blocks,
      status,
      scheduledAt: null,
      demoMetrics: { sent, opens, clicks },
      sentAt: status === "sent" ? `2026-10-0${8 - i}T13:00:00.000Z` : null,
    }),
  );
  save(tenant, "automations", {
    name: "Uma boa primeira impressão",
    trigger: "contact_added",
    tag: "Novos contatos",
    steps: [
      { type: "wait", value: "1 dia" },
      { type: "email", value: "Email de boas-vindas" },
    ],
    status: "draft",
    runs: 0,
  });
  return user;
}
