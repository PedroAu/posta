import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  realpathSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { maintenanceStatus } from "../maintenance.mjs";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(moduleDirectory, "../..");
const backupScript = join(projectRoot, "scripts", "backup-sqlite.py");

const LEDGER_SQL = `
CREATE TABLE schema_migrations(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  reversible INTEGER NOT NULL CHECK(reversible IN (0,1)),
  description TEXT NOT NULL
);`;

const essentialGroups = {
  tenants: [{ table: "tenants", orderBy: "id" }],
  users: [{ table: "users", orderBy: "id" }],
  contacts: [{ table: "contacts", orderBy: "id" }],
  suppressions: [{ table: "suppressions", orderBy: "tenant,email" }],
  campaigns: [
    { table: "entities", where: "kind='campaigns'", orderBy: "id" },
  ],
  jobs: [{ table: "jobs", orderBy: "id" }],
  feedback: [
    { table: "job_feedback", orderBy: "job" },
    { table: "provider_events", orderBy: "id" },
    { table: "sns_event_identities", orderBy: "topic_arn,message_id", emptyColumns: ["topic_arn", "message_id", "digest_version", "digest", "mapping_digest"] },
  ],
  settings: [
    { table: "tenants", columns: ["id", "settings"], orderBy: "id" },
  ],
};

const securityGroups = {
  campaignRuntime: [{table:'campaign_runtime_status',orderBy:'tenant,campaign',emptyColumns:['tenant','campaign','revision','materialization_id','authority_generation','version','status','scheduled_at','send_mode','approval_revision','base_version_hash','overrides_json','updated_at']}],
  scheduleStageScope: [{table:'campaign_schedule_stage_scope',orderBy:'singleton',emptyColumns:['singleton','intent_id','materialization_id','tenant','campaign','revision','phase','global_root','dependency_roots','validation_id','nonce']}],
  logoutOperationKeys: [{table:"logout_operation_keys",orderBy:"operation_id",emptyColumns:["operation_id","key_id","state"]}],
  loginOperations: [{table:"login_operations",orderBy:"operation_id",emptyColumns:["operation_id","tenant","user_id","request_fingerprint","session_token","state","expires","created"]}],
  logoutOperations: [{table:"logout_operations",orderBy:"operation_id",emptyColumns:["operation_id","request_fingerprint","tenant","user_id","created"]}],
  compactRevisions: [{ table: "campaign_revision_compact", orderBy: "revision", emptyColumns: ["revision", "tenant", "campaign", "approval_id", "projection_version", "projection_json", "projection_sha256", "dependency_roots", "source_global_root", "created_at", "invalidated_at", "invalidation_reason"] }],
  compactState: [{ table: "campaign_revision_compact_state", orderBy: "revision", emptyColumns: ["revision", "tenant", "campaign", "approval_id", "campaign_status", "invalidated_at", "invalidation_reason"] }],
  compactValidations: [{ table: "campaign_revision_validations", orderBy: "id", emptyColumns: ["id", "revision", "tenant", "campaign", "projection_sha256", "dependency_roots", "member_index_root", "schema_hash", "eligible_count", "previous_validation", "created_at"] }],
  compactValidationPages: [{ table: "campaign_revision_validation_pages", orderBy: "validation_id,position", emptyColumns: ["validation_id", "position", "validated_count", "next_cursor", "complete", "created_at"] }],
  compactValidationTip: [{ table: "campaign_revision_validation_tip", orderBy: "revision", emptyColumns: ["revision", "validation_id", "position"] }],
  compactValidationActive: [{ table: "campaign_revision_validation_active", orderBy: "revision", emptyColumns: ["revision", "validation_id", "position"] }],
  scheduleValidation: [{ table: "campaign_schedule_validations", orderBy: "intent_id", emptyColumns: ["intent_id","tenant","campaign","revision","materialization_id","authority_generation","dependency_roots","content_json","settings_json","purpose_id","window_start","window_end","eligible_count","round","state","target_count","validated_count","cursor","created_at","updated_at"] }],
  schedulePublicationScope: [{ table: "campaign_schedule_publish_scope", orderBy: "singleton", emptyColumns: ["singleton","intent_id","materialization_id","global_root","dependency_roots","nonce"] }],
  scheduleStaging: [{ table: "campaign_schedule_staging", orderBy: "intent_id", emptyColumns: ["intent_id", "materialization_id", "tenant", "campaign", "revision", "authority_generation", "actor", "state", "total", "staged_count", "cursor", "reason", "created_at", "updated_at"] }],
  scheduleStagedJobs: [{ table: "campaign_schedule_staged_jobs", orderBy: "job", emptyColumns: ["job", "intent_id", "tenant", "contact", "epoch_id", "purpose_id"] }],
  sessions: [{ table: "sessions", orderBy: "token" }],
  internalCredentials: [{ table: "meta", orderBy: "key" }],
  scheduleOperations: [{ table: "campaign_schedule_operations", orderBy: "operation_id", emptyColumns: ["operation_id", "tenant", "actor", "campaign", "action", "payload_hash", "state", "result", "created_at"] }],
  scheduleIntents: [{ table: "campaign_schedule_intents", orderBy: "id", emptyColumns: ["id", "tenant", "campaign", "revision", "mode", "due_at", "input_offset", "actor", "created_at"] }],
  scheduleAudit: [{ table: "campaign_schedule_audit", orderBy: "id", emptyColumns: ["id", "intent_id", "tenant", "campaign", "actor", "action", "created_at"] }],
  maintenanceOperations: [{ table: "maintenance_operations", orderBy: "operation_id", emptyColumns: ["operation_id", "lease_key", "kind", "installation_id", "instance_id", "host_id", "boot_id", "started_at", "ended_at", "state"] }],
  maintenanceAttempts: [{ table: "maintenance_send_attempts", orderBy: "attempt_id", emptyColumns: ["attempt_id", "operation_id", "tenant_id", "job_id", "channel", "started_at", "finished_at", "state", "provider_id"] }],
};

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function tableExists(db, name) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(name),
  );
}

function quoteIdentifier(value) {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error("Identificador SQLite inválido no catálogo de snapshot");
  }
  return `"${value}"`;
}

function tableColumns(db, table) {
  if (!tableExists(db, table)) return [];
  return db
    .prepare(`PRAGMA table_info(${quoteIdentifier(table)})`)
    .all()
    .map((column) => column.name);
}

function snapshotGroup(db, descriptors, { includeKeys = true } = {}) {
  const tables = [];
  const keys = [];
  let count = 0;
  for (const descriptor of descriptors) {
    const availableColumns = tableColumns(db, descriptor.table);
    const columns = descriptor.columns || availableColumns;
    if (!availableColumns.length) {
      // An additive future table with no rows has the same protected data
      // before and immediately after its migration; schema is checked separately.
      tables.push({ table: descriptor.table, columns: descriptor.emptyColumns || [], rows: [] });
      continue;
    }
    if (columns.some((column) => !availableColumns.includes(column))) {
      throw new Error(`Coluna protegida ausente em ${descriptor.table}`);
    }
    const sql = [
      `SELECT ${columns.map(quoteIdentifier).join(",")} FROM ${quoteIdentifier(descriptor.table)}`,
      descriptor.where ? `WHERE ${descriptor.where}` : "",
      `ORDER BY ${descriptor.orderBy
        .split(",")
        .map((column) => quoteIdentifier(column.trim()))
        .join(",")}`,
    ]
      .filter(Boolean)
      .join(" ");
    const rows = db.prepare(sql).all();
    count += rows.length;
    if (includeKeys) {
      for (const row of rows) {
        keys.push(
          [descriptor.table, row.id, row.tenant, row.email, row.job, row.key]
            .filter((value) => value !== undefined)
            .join(":"),
        );
      }
    }
    tables.push({ table: descriptor.table, columns, rows });
  }
  return {
    count,
    ...(includeKeys ? { keys } : {}),
    sha256: sha256(JSON.stringify(tables)),
  };
}

export function captureEssentialState(db) {
  return Object.fromEntries(
    Object.entries(essentialGroups).map(([group, descriptors]) => [
      group,
      snapshotGroup(db, descriptors),
    ]),
  );
}

export function captureProtectedState(db) {
  const essential = captureEssentialState(db);
  const security = Object.fromEntries(
    Object.entries(securityGroups).map(([group, descriptors]) => [
      group,
      snapshotGroup(db, descriptors, { includeKeys: false }),
    ]),
  );
  return {
    essential,
    security,
    sha256: sha256(JSON.stringify({ essential, security })),
  };
}

export function essentialCounts(state) {
  return Object.fromEntries(
    Object.entries(state).map(([group, value]) => [group, value.count]),
  );
}

export async function loadMigrations(directory = moduleDirectory) {
  const files = readdirSync(directory)
    .filter((file) => /^\d{4}-[a-z0-9-]+\.mjs$/.test(file))
    .sort();
  const migrations = [];
  for (const file of files) {
    const path = join(directory, file);
    const source = readFileSync(path);
    const checksum = sha256(source);
    const imported = await import(`${pathToFileURL(path).href}?sha256=${checksum}`);
    const migration = imported.default;
    if (
      !migration ||
      !/^\d{4}$/.test(migration.id) ||
      typeof migration.name !== "string" ||
      typeof migration.description !== "string" ||
      typeof migration.up !== "function" ||
      typeof migration.validateSchema !== "function" ||
      typeof migration.reversible !== "boolean" ||
      (migration.reversible && typeof migration.down !== "function")
    ) {
      throw new Error(`Contrato de migration inválido: ${file}`);
    }
    if (!file.startsWith(`${migration.id}-`)) {
      throw new Error(`ID ${migration.id} não corresponde ao arquivo ${file}`);
    }
    migrations.push({ ...migration, checksum, file, path });
  }
  const ids = migrations.map((migration) => migration.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error("IDs de migrations duplicados");
  }
  return migrations;
}

// Compare with a ledger created by this runner, including its autoindex and
// all attached objects. Exact DDL deliberately rejects unverified variants.
function ledgerCompatibility(db) {
  // Filtering by TEXT in SQL can hide a corrupted ledger name; decode and
  // validate every catalog row from exact SQLite bytes before filtering.
  const catalog = (connection) => {
    const fields=["type", "name", "tbl_name", "sql"];
    const projection=fields.map(field=>`typeof(${field}) AS ${field}_type,CAST(${field} AS BLOB) AS ${field}_bytes`).join(",");
    const rows=connection.prepare(`SELECT ${projection} FROM main.sqlite_schema`).all();
    const decoder=new TextDecoder("utf-8", { fatal:true, ignoreBOM:true });
    const decoded=[];
    for (const row of rows) {
      const item={};
      for (const field of fields) {
        if (field === "sql" && row.sql_type === "null") { item.sql=null; continue; }
        const bytes=row[`${field}_bytes`];
        if (row[`${field}_type`] !== "text" || !(bytes instanceof Uint8Array) || bytes.includes(0)) return null;
        try { item[field]=decoder.decode(bytes); } catch { return null; }
        if (item[field].includes("\uFEFF")) return null;
      }
      if (item.sql === null && item.type !== "index") return null;
      decoded.push(item);
    }
    return decoded.filter(row=>row.name === "schema_migrations" || row.tbl_name === "schema_migrations")
      .sort((a,b)=>a.type < b.type ? -1 : a.type > b.type ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  };
  const objects=catalog(db);
  if (objects === null) return "incompatible";
  if (!objects.length) return "absent";
  const reference = new DatabaseSync(":memory:");
  try {
    reference.exec(LEDGER_SQL);
    const expected=catalog(reference);
    return JSON.stringify(objects) === JSON.stringify(expected) ? "ok" : "incompatible";
  } finally { reference.close(); }
}

export function readAppliedMigrations(db) {
  const compatibility = ledgerCompatibility(db);
  if (compatibility === "absent") return [];
  if (compatibility !== "ok") throw new Error("Contrato de schema_migrations incompatível");
  // SQLite TEXT can contain embedded NUL and malformed UTF-8. The Node
  // driver may silently truncate on conversion, so inspect storage classes
  // and raw bytes before constructing any public history or comparing hashes.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const invalid = () => Object.assign(new Error("Dados de schema_migrations incompatíveis"), { code: "INVALID_MIGRATION_LEDGER_DATA" });
  const fields = ["id", "name", "checksum", "applied_at", "description"];
  const projection = fields.map((field) => `typeof(${field}) AS ${field}_type,CAST(${field} AS BLOB) AS ${field}_bytes`).join(",");
  const rows = db.prepare(`SELECT ${projection},typeof(reversible) AS reversible_type,reversible FROM schema_migrations ORDER BY CAST(id AS BLOB)`).all();
  return rows.map((row) => {
    const result = {};
    for (const field of fields) {
      const bytes = row[`${field}_bytes`];
      if (row[`${field}_type`] !== "text" || !(bytes instanceof Uint8Array) || bytes.includes(0)) throw invalid();
      try { result[field] = decoder.decode(bytes); } catch { throw invalid(); }
    }
    if (row.reversible_type !== "integer" || (row.reversible !== 0 && row.reversible !== 1)) throw invalid();
    return { id: result.id, name: result.name, checksum: result.checksum, applied_at: result.applied_at, reversible: row.reversible, description: result.description };
  });
}

export function validateMigrationHistory(migrations, applied) {
  const localById = new Map(migrations.map((migration) => [migration.id, migration]));
  const unknownApplied = applied
    .filter((row) => !localById.has(row.id))
    .map((row) => row.id);
  const checksumMismatches = applied
    .filter(
      (row) =>
        localById.has(row.id) && localById.get(row.id).checksum !== row.checksum,
    )
    .map((row) => row.id);
  const metadataMismatches = applied
    .filter((row) => {
      const local = localById.get(row.id);
      return local && (row.name !== local.name || row.description !== local.description ||
        row.reversible !== (local.reversible ? 1 : 0) ||
        typeof row.applied_at !== "string" || Number.isNaN(Date.parse(row.applied_at)));
    })
    .map((row) => row.id);
  const appliedIds = applied.map((row) => row.id);
  const expectedPrefix = migrations.slice(0, applied.length).map((item) => item.id);
  const orderValid =
    appliedIds.length <= migrations.length &&
    appliedIds.every((id, index) => id === expectedPrefix[index]);
  return { unknownApplied, checksumMismatches, metadataMismatches, orderValid };
}

function assertHistoryValid(validation) {
  if (validation.unknownApplied.length) {
    throw new Error(
      `Migration aplicada sem arquivo local: ${validation.unknownApplied.join(", ")}`,
    );
  }
  if (validation.checksumMismatches.length) {
    throw new Error(
      `Checksum divergente em migration aplicada: ${validation.checksumMismatches.join(", ")}`,
    );
  }
  if (validation.metadataMismatches.length) {
    throw new Error(`Metadados divergentes em migration aplicada: ${validation.metadataMismatches.join(", ")}`);
  }
  if (!validation.orderValid) {
    throw new Error("Histórico de migrations não é um prefixo ordenado do catálogo local");
  }
}

function integrity(db) {
  const result = db.prepare("PRAGMA integrity_check").all();
  return result.length === 1 && result[0].integrity_check === "ok"
    ? "ok"
    : result.map((row) => row.integrity_check).join("; ");
}

function foreignKeyViolations(db) {
  return db.prepare("PRAGMA foreign_key_check").all();
}

function activeQueueCount(db) {
  if (!tableExists(db, "jobs")) return 0;
  return db
    .prepare("SELECT COUNT(*) AS total FROM jobs WHERE status IN ('queued','processing','staged')")
    .get().total;
}

function gateState(env, name) {
  if (!(name in env)) return "unset";
  if (env[name] === "true") return "enabled";
  if (env[name] === "false") return "disabled";
  return "invalid";
}

export function inspectDatabase(db, migrations, env = process.env) {
  let ledger = ledgerCompatibility(db);
  let applied = [];
  if (ledger !== "incompatible") {
    try { applied = readAppliedMigrations(db); }
    catch (error) {
      if (error?.code !== "INVALID_MIGRATION_LEDGER_DATA") throw error;
      ledger = "incompatible";
    }
  }
  const validation = validateMigrationHistory(migrations, applied);
  const appliedIds = new Set(applied.map((row) => row.id));
  const state = captureEssentialState(db);
  const foreignKeys = foreignKeyViolations(db);
  const databaseIntegrity = integrity(db);
  const currentVersion = applied.at(-1)?.id ?? null;
  const pendingMigrations = migrations.filter((migration) => !appliedIds.has(migration.id));
  let schemaCompatibility = ledger === "incompatible" ? "Contrato de schema_migrations incompatível" : "ok";
  try {
    if (ledger !== "incompatible" && validation.orderValid &&
        !validation.unknownApplied.length && !validation.checksumMismatches.length &&
        !validation.metadataMismatches.length) {
      const current = migrations.find((migration) => migration.id === currentVersion);
      if (current) current.validateSchema(db);
      const next = pendingMigrations[0];
      if (next && typeof next.preflight === "function") next.preflight(db);
    }
  } catch (error) {
    const journalObjects = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name IN ('posta_freshness_head','posta_freshness_log') LIMIT 1").get();
    schemaCompatibility = journalObjects
      ? "Schema incompatível: objetos de journal detectados; uma transição autenticada e reconciliação são necessárias."
      : error.message;
  }
  const gates = {
    send: gateState(env, "SEND_ENABLED"),
    testSend: gateState(env, "TEST_SEND_ENABLED"),
  };
  const activeQueue = activeQueueCount(db);
  // Existing 0002+ databases may have live HTTP/worker operations. Bootstrap
  // from v0/0001 is allowed under the original gate; subsequent migrations
  // require the durable quiescence protocol as well.
  const maintenanceRequired = applied.some((row) => row.id === "0002" && row.name === "campaign-approval");
  let maintenance = null;
  if (tableExists(db, "meta") && tableExists(db, "jobs")) {
    try { maintenance = maintenanceStatus(db); }
    catch { maintenance = { active: null, leases: null, processing: null, drained: false }; }
  }
  const databaseValid =
    databaseIntegrity === "ok" &&
    foreignKeys.length === 0 &&
    validation.unknownApplied.length === 0 &&
    validation.checksumMismatches.length === 0 &&
    validation.metadataMismatches.length === 0 &&
    validation.orderValid &&
    schemaCompatibility === "ok";
  const readyForMigration =
    databaseValid &&
    activeQueue === 0 &&
    gates.send === "disabled" &&
    gates.testSend === "disabled" &&
    (!maintenanceRequired || maintenance?.drained === true);
  return {
    schemaVersion: currentVersion,
    integrity: databaseIntegrity,
    foreignKeyViolations: foreignKeys.length,
    ledgerCompatibility: ledger,
    schemaCompatibility,
    counts: essentialCounts(state),
    activeQueue,
    maintenanceRequired,
    maintenance,
    gates,
    migrations: {
      applied: applied.map((row) => row.id),
      pending: pendingMigrations.map((migration) => migration.id),
      unknownApplied: validation.unknownApplied,
      checksumMismatches: validation.checksumMismatches,
      metadataMismatches: validation.metadataMismatches,
      orderValid: validation.orderValid,
    },
    databaseValid,
    readyForMigration,
  };
}

function assertReadyForMigration(status, maintenanceRequired = status.maintenanceRequired) {
  if (!status.databaseValid) {
    throw new Error(`Banco reprovado na integridade, FKs, histórico ou schema: ${status.schemaCompatibility}`);
  }
  if (status.activeQueue !== 0) {
    throw new Error(`Migration bloqueada: fila ativa (${status.activeQueue})`);
  }
  if (status.gates.send !== "disabled" || status.gates.testSend !== "disabled") {
    throw new Error(
      `Migration bloqueada: gates devem estar explicitamente disabled (send=${status.gates.send}, testSend=${status.gates.testSend})`,
    );
  }
  if (maintenanceRequired && status.maintenance?.drained !== true) {
    throw new Error("Migration bloqueada: manutenção deve estar ativa e drenada, sem operações ou jobs em processamento.");
  }
}

function ensureLedger(db) {
  const compatibility = ledgerCompatibility(db);
  if (compatibility === "absent") db.exec(LEDGER_SQL);
  else if (compatibility !== "ok") throw new Error("Contrato de schema_migrations incompatível");
}

function safeTimestamp(date = new Date()) {
  return date.toISOString().replaceAll(":", "-").replaceAll(".", "-");
}

function createPreMutationBackupInternal({
  databasePath,
  backupDirectory,
  action,
  schemaVersion,
  now = new Date(),
}) {
  const source = resolve(databasePath);
  const targetDirectory = resolve(
    backupDirectory || join(dirname(source), "migration-backups"),
  );
  mkdirSync(targetDirectory, { recursive: true, mode: 0o700 });
  if ((statSync(targetDirectory).mode & 0o077) !== 0) {
    throw new Error("Diretório de backup deve ser privado");
  }
  const destination = join(
    targetDirectory,
    `${basename(source)}.${safeTimestamp(now)}.${action}.sqlite`,
  );
  if (resolve(destination) === source) {
    throw new Error("O backup deve ficar fora do arquivo de origem");
  }
  execFileSync("python3", [backupScript, source, destination], {
    stdio: "pipe",
  });
  const backupDb = new DatabaseSync(destination, { readOnly: true });
  let backupIntegrity;
  let protectedState;
  try {
    backupIntegrity = integrity(backupDb);
    protectedState = captureProtectedState(backupDb);
  } finally {
    backupDb.close();
  }
  if (backupIntegrity !== "ok") {
    throw new Error("Backup reprovado no PRAGMA integrity_check");
  }
  const bytes = statSync(destination).size;
  const digest = sha256(readFileSync(destination));
  const manifest = {
    schema: 1,
    action,
    createdAt: now.toISOString(),
    source,
    destination,
    bytes,
    sha256: digest,
    schemaVersion,
    integrity: backupIntegrity,
    counts: essentialCounts(protectedState.essential),
    protectedState: {
      sha256: protectedState.sha256,
      security: Object.fromEntries(
        Object.entries(protectedState.security).map(([group, value]) => [
          group,
          { count: value.count, sha256: value.sha256 },
        ]),
      ),
    },
  };
  const manifestPath = `${destination}.manifest.json`;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  chmodSync(manifestPath, 0o600);
  const verified = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    verified.sha256 !== digest ||
    verified.bytes !== bytes ||
    !existsSync(verified.destination)
  ) {
    throw new Error("Manifesto do backup não pôde ser verificado");
  }
  return {
    file: basename(destination),
    manifestFile: basename(manifestPath),
    bytes,
    sha256: digest,
    schemaVersion,
    integrity: backupIntegrity,
    counts: manifest.counts,
    protectedState: manifest.protectedState,
  };
}

export function createPreMutationBackup(options) {
  try {
    return createPreMutationBackupInternal(options);
  } catch (error) {
    throw new Error("Falha ao preparar ou verificar backup pré-migration", {
      cause: error,
    });
  }
}

function configureMutableConnection(db) {
  db.exec("PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=10000;");
}

function assertDatabaseIdentity(db, databasePath) {
  const main = db.prepare("PRAGMA database_list").all().find((item) => item.name === "main");
  if (!main?.file || !databasePath || databasePath === ":memory:") {
    throw new Error("Migration exige banco principal em arquivo identificável");
  }
  try {
    const connectedPath = realpathSync(main.file);
    const requestedPath = realpathSync(resolve(databasePath));
    const connected = statSync(connectedPath);
    const requested = statSync(requestedPath);
    if (!connected.isFile() || !requested.isFile() ||
        connectedPath !== requestedPath || connected.dev !== requested.dev || connected.ino !== requested.ino) {
      throw new Error("mismatch");
    }
    return { dev: connected.dev, ino: connected.ino, path: connectedPath };
  } catch {
    throw new Error("Arquivo de backup não corresponde ao banco da conexão");
  }
}

export function applyUp({
  db,
  databasePath,
  migrations,
  backupDirectory,
  now = new Date(),
  env = process.env,
}) {
  assertDatabaseIdentity(db, databasePath);
  configureMutableConnection(db);
  db.exec("BEGIN IMMEDIATE");
  let committed = false, commitStarted = false;
  try {
    const applied = readAppliedMigrations(db);
    const validation = validateMigrationHistory(migrations, applied);
    assertHistoryValid(validation);
    const statusBefore = inspectDatabase(db, migrations, env);
    const appliedIds = new Set(applied.map((row) => row.id));
    const pending = migrations.filter(
      (migration) => !appliedIds.has(migration.id),
    );
    if (!pending.length) {
      assertReadyForMigration(statusBefore, false);
      db.exec("ROLLBACK");
      return { changed: false, applied: [], backup: null, status: statusBefore };
    }
    assertReadyForMigration(statusBefore);
    const identity = assertDatabaseIdentity(db, databasePath);
    const protectedBefore = captureProtectedState(db).sha256;
    const backup = createPreMutationBackup({
      databasePath: identity.path,
      backupDirectory,
      action: "up",
      schemaVersion: applied.at(-1)?.id ?? null,
      now,
    });
    const afterBackupIdentity = assertDatabaseIdentity(db, databasePath);
    if (identity.path !== afterBackupIdentity.path ||
        identity.dev !== afterBackupIdentity.dev ||
        identity.ino !== afterBackupIdentity.ino ||
        protectedBefore !== backup.protectedState.sha256) {
      throw new Error("Backup não corresponde ao estado protegido da conexão");
    }
    ensureLedger(db);
    const insert = db.prepare(
      "INSERT INTO schema_migrations(id,name,checksum,applied_at,reversible,description) VALUES(?,?,?,?,?,?)",
    );
    for (const migration of pending) {
      if (typeof migration.preflight === "function") migration.preflight(db);
      migration.up(db);
      migration.validateSchema(db);
      insert.run(
        migration.id,
        migration.name,
        migration.checksum,
        now.toISOString(),
        migration.reversible ? 1 : 0,
        migration.description,
      );
    }
    const transactionStatus = inspectDatabase(db, migrations, env);
    assertReadyForMigration(transactionStatus, statusBefore.maintenanceRequired);
    commitStarted = true;
    db.exec("COMMIT");
    committed = true;
    return {
      changed: true,
      applied: pending.map((migration) => migration.id),
      backup,
      status: inspectDatabase(db, migrations, env),
    };
  } catch (error) {
    if (committed) throw Object.assign(new Error("Migration confirmada, mas inspeção posterior indisponível; reconcilie o banco e o ledger antes de nova tentativa."), { code: "MIGRATION_COMMITTED_STATUS_UNAVAILABLE", cause: error });
    if (commitStarted) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
      throw Object.assign(new Error("Resultado do commit da migration desconhecido; reconcilie o banco e o ledger antes de nova tentativa."), { code: "MIGRATION_COMMIT_OUTCOME_UNKNOWN", cause: error });
    }
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

export function applyDown({
  db,
  databasePath,
  migrations,
  backupDirectory,
  steps = 1,
  now = new Date(),
  env = process.env,
}) {
  assertDatabaseIdentity(db, databasePath);
  configureMutableConnection(db);
  if (!Number.isSafeInteger(steps) || steps < 1) {
    throw new Error("steps deve ser um inteiro positivo");
  }
  db.exec("BEGIN IMMEDIATE");
  let committed = false, commitStarted = false;
  try {
    const applied = readAppliedMigrations(db);
    const validation = validateMigrationHistory(migrations, applied);
    assertHistoryValid(validation);
    const statusBefore = inspectDatabase(db, migrations, env);
    assertReadyForMigration(statusBefore);
    const localById = new Map(
      migrations.map((migration) => [migration.id, migration]),
    );
    const targets = applied
      .slice(-steps)
      .reverse()
      .map((row) => localById.get(row.id));
    if (!targets.length) {
      db.exec("ROLLBACK");
      return { changed: false, reverted: [], backup: null, status: statusBefore };
    }
    const irreversible = targets.find(
      (migration) =>
        !migration.reversible || typeof migration.down !== "function",
    );
    if (irreversible) {
      throw new Error(
        `Migration ${irreversible.id} é irreversível; aplique uma correção forward antes de tentar down`,
      );
    }
    const identity = assertDatabaseIdentity(db, databasePath);
    const protectedBefore = captureProtectedState(db).sha256;
    const backup = createPreMutationBackup({
      databasePath: identity.path,
      backupDirectory,
      action: "down",
      schemaVersion: applied.at(-1)?.id ?? null,
      now,
    });
    const afterBackupIdentity = assertDatabaseIdentity(db, databasePath);
    if (identity.path !== afterBackupIdentity.path ||
        identity.dev !== afterBackupIdentity.dev ||
        identity.ino !== afterBackupIdentity.ino ||
        protectedBefore !== backup.protectedState.sha256) {
      throw new Error("Backup não corresponde ao estado protegido da conexão");
    }
    const remove = db.prepare("DELETE FROM schema_migrations WHERE id=?");
    for (const migration of targets) {
      migration.down(db);
      remove.run(migration.id);
    }
    const transactionStatus = inspectDatabase(db, migrations, env);
    assertReadyForMigration(transactionStatus, statusBefore.maintenanceRequired);
    commitStarted = true;
    db.exec("COMMIT");
    committed = true;
    return {
      changed: true,
      reverted: targets.map((migration) => migration.id),
      backup,
      status: inspectDatabase(db, migrations, env),
    };
  } catch (error) {
    if (committed) throw Object.assign(new Error("Rollback confirmado, mas inspeção posterior indisponível; reconcilie o banco e o ledger antes de nova tentativa."), { code: "MIGRATION_COMMITTED_STATUS_UNAVAILABLE", cause: error });
    if (commitStarted) {
      try { if (db.isTransaction) db.exec("ROLLBACK"); } catch {}
      throw Object.assign(new Error("Resultado do commit do rollback desconhecido; reconcilie o banco e o ledger antes de nova tentativa."), { code: "MIGRATION_COMMIT_OUTCOME_UNKNOWN", cause: error });
    }
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw error;
  }
}

export function openReadOnlyDatabase(databasePath) {
  const path = resolve(databasePath);
  if (!existsSync(path)) throw new Error("O banco informado não existe");
  return new DatabaseSync(path, { readOnly: true });
}

export function openMutableDatabase(databasePath) {
  const path = resolve(databasePath);
  mkdirSync(dirname(path), { recursive: true });
  return new DatabaseSync(path);
}
