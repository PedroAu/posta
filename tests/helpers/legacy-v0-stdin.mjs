import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

// A large synthetic database can fill the synchronous stdin pipe before
// the worker sees EOF. Keep the transport in memory and out of argv.
export async function runLegacyProbe(worker, input) {
  const payload = JSON.stringify(input);
  // The read-only oracle checks the parent of an existing recovery directory.
  // For writable clones the parent must clean up even if the worker is killed.
  const root = basename(worker) === 'legacy-v0-recovery-oracle.mjs'
    ? null : mkdtempSync(join(tmpdir(), 'posta-v0-probe-'));
  try {
    return await new Promise((resolve, reject) => {
      let inputFailed = false;
      const child = execFile(process.execPath, ['--no-warnings', worker], {
        env: { TMPDIR: root ?? tmpdir() }, timeout: 60_000, killSignal: 'SIGKILL',
      }, (error, stdout, stderr) => {
        // The negative probe deliberately exits with code 1.
        if (inputFailed || (error && (error.killed || error.code !== 1))) {
          reject(new Error('V0 probe did not finish normally'));
          return;
        }
        resolve({ status: error ? 1 : 0, stdout, stderr });
      });
      child.stdin.on('error', () => { inputFailed = true; });
      child.stdin.end(payload);
    });
  } finally {
    if (root) rmSync(root, { recursive: true, force: true });
  }
}
