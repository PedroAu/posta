#!/usr/bin/env node
import "dotenv/config";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyDown,
  applyUp,
  inspectDatabase,
  loadMigrations,
  openMutableDatabase,
  openReadOnlyDatabase,
} from "../server/migrations/runner.mjs";

function usage() {
  return "Uso: node scripts/db-migrate.mjs <status|preflight|up|down> --db <arquivo.sqlite> [--backup-dir <diretório>] [--steps <n>]";
}

export function parseArguments(argv) {
  const [command, ...tokens] = argv;
  if (!command || !["status", "preflight", "up", "down"].includes(command)) {
    throw new Error(usage());
  }
  const options = { command, steps: 1 };
  for (let index = 0; index < tokens.length; index += 2) {
    const key = tokens[index];
    const value = tokens[index + 1];
    if (!key?.startsWith("--") || value === undefined) throw new Error(usage());
    if (key === "--db") options.databasePath = resolve(value);
    else if (key === "--backup-dir") options.backupDirectory = resolve(value);
    else if (key === "--steps") options.steps = Number(value);
    else throw new Error(`Opção desconhecida: ${key}`);
  }
  if (!options.databasePath) throw new Error("--db é obrigatório; não há banco padrão");
  if (!Number.isSafeInteger(options.steps) || options.steps < 1) {
    throw new Error("--steps deve ser um inteiro positivo");
  }
  return options;
}

function summarizeBackup(backup) {
  if (!backup) return null;
  return backup;
}

export function sanitizeError(message, argv = []) {
  let sanitized = String(message);
  for (let index = 0; index < argv.length; index += 1) {
    if (!["--db", "--backup-dir"].includes(argv[index])) continue;
    const value = argv[index + 1];
    if (!value) continue;
    const absolute = resolve(value);
    const replacement = argv[index] === "--db" ? "<database>" : "<backup-dir>";
    sanitized = sanitized.replaceAll(absolute, replacement).replaceAll(value, replacement);
  }
  return sanitized;
}

export async function run(argv, env = process.env) {
  const options = parseArguments(argv);
  const migrations = await loadMigrations();
  const readOnly = ["status", "preflight"].includes(options.command);
  const db = readOnly
    ? openReadOnlyDatabase(options.databasePath)
    : openMutableDatabase(options.databasePath);
  try {
    if (readOnly) {
      const status = inspectDatabase(db, migrations, env);
      return {
        command: options.command,
        database: { filename: basename(options.databasePath) },
        ...status,
      };
    }
    const result =
      options.command === "up"
        ? applyUp({
            db,
            databasePath: options.databasePath,
            migrations,
            backupDirectory: options.backupDirectory,
            env,
          })
        : applyDown({
            db,
            databasePath: options.databasePath,
            migrations,
            backupDirectory: options.backupDirectory,
            steps: options.steps,
            env,
          });
    return {
      command: options.command,
      database: { filename: basename(options.databasePath) },
      ...result,
      backup: summarizeBackup(result.backup),
    };
  } finally {
    db.close();
  }
}

const isMain =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  run(process.argv.slice(2))
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch((error) => {
      console.error(
        JSON.stringify({
          ok: false,
          error: sanitizeError(error.message, process.argv.slice(2)),
          ...(["MIGRATION_COMMITTED_STATUS_UNAVAILABLE", "MIGRATION_COMMIT_OUTCOME_UNKNOWN"].includes(error.code) ? { code: error.code } : {}),
        }),
      );
      process.exitCode = 1;
    });
}
