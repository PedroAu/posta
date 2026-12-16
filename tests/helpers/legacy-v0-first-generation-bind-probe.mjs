// Optional observer for the four positive controller-restart tests only.
// Record calls at the worker launch boundary, including failed/lost replies.
// No packet, path, key or signature is sent over the separate counting pipe.
import assert from 'node:assert/strict';
import processes from 'node:child_process';
import { writeSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

const controller = fileURLToPath(new URL('./legacy-v0-first-generation-restart.mjs', import.meta.url));
const worker = fileURLToPath(new URL('./legacy-v0-first-generation-worker.mjs', import.meta.url));

if (process.argv[1] === controller) {
  const { spawnSync } = processes;
  processes.spawnSync = (executable, args, options) => {
    if (args?.includes(worker)) {
      const op = JSON.parse(options.input).action;
      const mark = { observe: 'O', reserve: 'R', bind: 'B' }[op];
      if (mark) assert.equal(writeSync(4, mark), 1);
    }
    return spawnSync(executable, args, options);
  };
  syncBuiltinESMExports();
} else if (process.argv[1]?.endsWith('/legacy-v0-first-generation.test.mjs')) {
  const { fork } = processes;
  const killed = new Map();
  const counts = {};
  processes.fork = (file, args, options) => {
    if (file !== controller) return fork(file, args, options);
    const child = fork(file, args, {
      ...options, execArgv: [...options.execArgv, '--import', import.meta.url],
      stdio: ['pipe', 'pipe', 'pipe', 'ipc', 'pipe'],
    });
    let phase, trace = '';
    child.stdio[4].on('data', bytes => { trace += bytes; });
    child.on('message', ({ action, payload }) => {
      if (action === 'save') phase = payload.phase;
      if (action === 'lost-reply') phase = action;
    });
    child.once('close', (code, signal) => {
      assert.ok(trace.includes('O')); // Each process must reach the probe.
      const binds = trace.split('B').length - 1;
      if (signal === 'SIGKILL') {
        assert.equal(trace.split('R').length, 2);
        killed.set(options.cwd, { phase, binds });
      } else {
        assert.equal(code, 0);
        assert.ok(!trace.includes('R'));
        const prior = killed.get(options.cwd);
        counts[prior.phase] = [prior.binds, binds];
        killed.delete(options.cwd);
      }
    });
    return child;
  };
  syncBuiltinESMExports();
  process.once('exit', () => {
    assert.equal(killed.size, 0);
    assert.deepEqual(counts, { committed: [0,1], sealed: [0,1], 'lost-reply': [1,0], bound: [1,0] });
    writeSync(1, `bind calls [original,replacement] ${JSON.stringify(counts)}\n`);
  });
}
