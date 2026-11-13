// Diagnostic instrumentation only; not an approved security boundary.
const timers = require('node:timers');
const promises = require('node:timers/promises');
const childProcess = require('node:child_process');
const { syncBuiltinESMExports } = require('node:module');
const originalTimeout = timers.setTimeout;
let blocked = 0;
const refuse = () => { blocked += 1; throw new Error('diagnostic guard: blocked'); };
for (const name of ['setTimeout', 'setInterval', 'setImmediate']) {
  globalThis[name] = refuse;
  timers[name] = refuse;
  if (name in promises) promises[name] = refuse;
}
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[name] = refuse;
}
syncBuiltinESMExports();
globalThis.__rollbackDiagnostic = Object.freeze({
  blocked: () => blocked,
  wait: (callback, delay) => originalTimeout(callback, delay),
});
