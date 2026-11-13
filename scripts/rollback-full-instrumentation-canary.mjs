#!/usr/bin/env node
// Diagnostic canary; never imports or executes the historical release.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const image = 'sha256:fc61ed42f67ea0842dca07de931d978d0aa0993ed96067edf990dad08ac1d015';
const preload = fileURLToPath(new URL('./rollback-timer-guard-diagnostic.cjs', import.meta.url));
const canary = `
const fs = require('node:fs');
const timers = require('node:timers');
const promises = require('node:timers/promises');
const child = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const dir = '/tmp/posta-full-canary';
fs.mkdirSync(dir);
const file = dir + '/fixture.sqlite';
let db = new DatabaseSync(file);
db.exec("CREATE TABLE jobs(id TEXT PRIMARY KEY,status TEXT,error TEXT); INSERT INTO jobs VALUES('j','queued',NULL)");
db.close();
fs.chmodSync(file, 0o444);
fs.chmodSync(dir, 0o555);
db = new DatabaseSync(file);
let writeDenied = false;
try { db.prepare("UPDATE jobs SET status='failed',error=? WHERE status='processing'").run('interrupted'); }
catch (error) { writeDenied = /readonly database/i.test(error.message); }
finally { db.close(); }
let callbacks = 0;
const attempts = [
  () => setInterval(() => callbacks++, 10),
  () => setTimeout(() => callbacks++, 10),
  () => setImmediate(() => callbacks++),
  () => timers.setInterval(() => callbacks++, 10),
  () => timers.setTimeout(() => callbacks++, 10),
  () => promises.setTimeout(10),
  () => child.spawn(process.execPath, ['-e', 'process.exit(0)']),
];
let denied = 0;
for (const attempt of attempts) { try { attempt(); } catch { denied++; } }
globalThis.__rollbackDiagnostic.wait(() => {
  const result = { denied, callbacks, writeDenied, blocked: globalThis.__rollbackDiagnostic.blocked(), releaseStarted: false };
  console.log(JSON.stringify(result));
  if (denied !== attempts.length || callbacks !== 0 || !writeDenied) process.exitCode = 1;
}, 100);
`;
const args = [
  'run', '--rm', '--pull=never', '--network', 'none', '--read-only',
  '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
  '--pids-limit', '32', '--memory', '192m', '--cpus', '1',
  '--tmpfs', '/tmp:rw,noexec,nosuid,size=16m,mode=1777',
  '--mount', `type=bind,source=${preload},target=/guard/preload.cjs,readonly`,
  '--entrypoint', 'node', image, '--require', '/guard/preload.cjs', '-e', canary,
];
const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 30000 });
if (result.error || result.status !== 0) {
  console.error('Canário falhou; não iniciar release anterior.');
  process.exitCode = 1;
} else {
  try {
    const observed = JSON.parse(result.stdout.trim().split('\n').at(-1));
    if (observed.denied !== 7 || observed.callbacks !== 0 || !observed.writeDenied || observed.releaseStarted !== false) throw new Error('unexpected');
    console.log(JSON.stringify({ image, ...observed, instrumented: true, gate: 'NOT_READY' }));
  } catch {
    console.error('Saída inesperada; não iniciar release anterior.');
    process.exitCode = 1;
  }
}
