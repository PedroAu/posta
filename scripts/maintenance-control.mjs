#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { activateMaintenance, maintenanceStatus } from "../server/maintenance.mjs";

export function run(args) {
  const [command, flag, path, actorFlag, actor] = args;
  if (!["status", "activate"].includes(command) || flag !== "--db" || !path || (command === "status" && args.length !== 3) || (command === "activate" && (args.length !== 5 || actorFlag !== "--actor" || !actor))) {
    throw new Error("Uso: maintenance-control.mjs status --db <arquivo> | activate --db <arquivo> --actor <operador>");
  }
  const resolved = resolve(path);
  if (!existsSync(resolved) || !statSync(resolved).isFile()) throw new Error("Banco informado não existe.");
  const db = new DatabaseSync(resolved, { readOnly: command === "status" });
  try {
    db.exec("PRAGMA busy_timeout=10000");
    return command === "activate" ? activateMaintenance(db, actor) : maintenanceStatus(db);
  } finally { db.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { console.log(JSON.stringify(run(process.argv.slice(2)))); }
  catch { console.error(JSON.stringify({ error: "Não foi possível executar o controle de manutenção." })); process.exitCode = 1; }
}
