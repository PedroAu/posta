#!/usr/bin/env node
// Diagnostic only: this never loads or starts the old Posta entry point.
import { spawnSync } from "node:child_process";

const image = "sha256:fc61ed42f67ea0842dca07de931d978d0aa0993ed96067edf990dad08ac1d015";
const canary = `
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const dir = '/tmp/posta-canary';
fs.mkdirSync(dir);
const file = dir + '/fixture.sqlite';
let db = new DatabaseSync(file);
db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,error TEXT); INSERT INTO jobs VALUES('j','queued',NULL)");
db.close();
fs.chmodSync(file, 0o444);
fs.chmodSync(dir, 0o555);
db = new DatabaseSync(file);
let writeDenied = false;
try {
  db.prepare("UPDATE jobs SET status='failed',error=? WHERE status='processing'").run('interrupted');
} catch (error) {
  writeDenied = /readonly database/i.test(error.message);
} finally { db.close(); }
let ticks = 0;
const timer = setInterval(() => {
  if (++ticks === 2) {
    clearInterval(timer);
    console.log(JSON.stringify({ writeDenied, ticks, releaseStarted: false }));
    if (!writeDenied) process.exitCode = 1;
  }
}, 25);
`;
const args = [
  "run", "--rm", "--pull=never", "--network", "none", "--read-only",
  "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--pids-limit", "32", "--memory", "192m", "--cpus", "1",
  "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m,mode=1777",
  "--entrypoint", "node", image, "-e", canary,
];
const result = spawnSync("docker", args, { encoding: "utf8", timeout: 30000 });
if (result.error || result.status !== 0) {
  console.error("Canário indisponível ou falhou; não iniciar release anterior.");
  process.exitCode = 1;
} else {
  const lines = result.stdout.trim().split("\n");
  try {
    const observed = JSON.parse(lines.at(-1));
    if (observed.writeDenied !== true || observed.ticks !== 2 || observed.releaseStarted !== false) {
      throw new Error("Resultado inesperado");
    }
    console.log(JSON.stringify({ image, ...observed, gate: "NOT_READY" }));
  } catch {
    console.error("Saída inesperada; não iniciar release anterior.");
    process.exitCode = 1;
  }
}
