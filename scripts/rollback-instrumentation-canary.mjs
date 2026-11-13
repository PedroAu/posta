#!/usr/bin/env node
// Runs only a synthetic Node canary with a deliberately instrumented timer API.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const image = "sha256:fc61ed42f67ea0842dca07de931d978d0aa0993ed96067edf990dad08ac1d015";
const preload = fileURLToPath(new URL("./rollback-interval-canary-preload.cjs", import.meta.url));
const canary = `
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const dir = '/tmp/posta-instrumentation-canary'; fs.mkdirSync(dir);
const file = dir + '/fixture.sqlite';
let db = new DatabaseSync(file);
db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,error TEXT); INSERT INTO jobs VALUES('j','queued',NULL)");
db.close(); fs.chmodSync(file, 0o444); fs.chmodSync(dir, 0o555);
db = new DatabaseSync(file);
let writeDenied = false;
try { db.prepare("UPDATE jobs SET status='failed',error=? WHERE status='processing'").run('interrupted'); }
catch (error) { writeDenied = /readonly database/i.test(error.message); }
finally { db.close(); }
let ticks = 0;
setInterval(() => { ticks++; }, 10).unref();
let moduleTicks = 0;
const timers = require('node:timers');
const moduleTimer = timers.setInterval(() => {
  if (++moduleTicks === 2) timers.clearInterval(moduleTimer);
}, 10);
let chainedTimeouts = 0;
function chainedTimer() {
  if (++chainedTimeouts < 2) setTimeout(chainedTimer, 10);
}
setTimeout(chainedTimer, 10);
setTimeout(() => {
  console.log(JSON.stringify({ writeDenied, ticks, moduleTicks, chainedTimeouts, intervalRequestsBlocked: globalThis.__rollbackCanaryIntervalsBlocked(), releaseStarted: false }));
  if (!writeDenied || ticks !== 0 || moduleTicks !== 2 || chainedTimeouts !== 2 || globalThis.__rollbackCanaryIntervalsBlocked() !== 1) process.exitCode = 1;
}, 100);
`;
const args = [
  "run", "--rm", "--pull=never", "--network", "none", "--read-only",
  "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
  "--pids-limit", "32", "--memory", "192m", "--cpus", "1",
  "--tmpfs", "/tmp:rw,noexec,nosuid,size=16m,mode=1777",
  "--mount", `type=bind,source=${preload},target=/guard/preload.cjs,readonly`,
  "--entrypoint", "node", image, "--require", "/guard/preload.cjs", "-e", canary,
];
const result = spawnSync("docker", args, { encoding: "utf8", timeout: 30000 });
if (result.error || result.status !== 0) {
  console.error("Canário instrumentado indisponível ou falhou; não iniciar release anterior.");
  process.exitCode = 1;
} else {
  try {
    const observed = JSON.parse(result.stdout.trim().split("\n").at(-1));
    if (!observed.writeDenied || observed.ticks !== 0 || observed.moduleTicks !== 2 || observed.chainedTimeouts !== 2 || observed.intervalRequestsBlocked !== 1 || observed.releaseStarted !== false) throw new Error("Resultado inesperado");
    console.log(JSON.stringify({ image, ...observed, instrumented: true, gate: "NOT_READY" }));
  } catch {
    console.error("Saída inesperada; não iniciar release anterior.");
    process.exitCode = 1;
  }
}
