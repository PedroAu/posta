// Story 1.1.2 · E6. Synthetic V0 source and process helpers for the real
// executor. Only fixture data; credentials are random per test and travel
// through descriptor 3, never argv or environment.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { hashPasswordCredential } from '../../server/password-credential.mjs';

export const executor = fileURLToPath(new URL('../../scripts/legacy-v0-migration-executor.mjs', import.meta.url));
const child = fileURLToPath(new URL('./legacy-v0-executor-child.mjs', import.meta.url));
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const OLD_PASSWORD = 'prior-synthetic-password';
// 64-hex like V0 issues; shorter legacy secrets are refused by classifyV0.
export const OLD_SESSION = 'cd'.repeat(32);
export const OLD_KEY = 'ab'.repeat(32);
export const OLD_JOB_TOKEN = 'ef'.repeat(32);

export function privateRoot(t, prefix = 'posta-v0-exec-') {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => {
    // Sealed files are 0400; make the tree removable before deleting it.
    const walk = dir => {
      chmodSync(dir, 0o700);
      for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (lstatSync(path).isDirectory()) walk(path);
        else chmodSync(path, 0o600);
      }
    };
    try { walk(root); } catch { /* best effort */ }
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

// Same synthetic variant as the materializer fixture: old scrypt password,
// active session, old signing key and the fixture job token.
export function createV0Source(root, mutate) {
  const dir = join(root, 'source');
  mkdirSync(dir, { mode: 0o700 });
  const path = join(dir, 'posta-v0.sqlite');
  const fixture = readFileSync(new URL('../fixtures/legacy-v0.sql', import.meta.url));
  assert.equal(sha(fixture), '7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82');
  const db = new DatabaseSync(path);
  try {
    db.exec(fixture.toString());
    db.prepare('UPDATE users SET password=?').run(hashPasswordCredential(OLD_PASSWORD));
    db.prepare('UPDATE meta SET value=?').run(OLD_KEY);
    db.prepare("UPDATE sessions SET token=?,expires=?").run(OLD_SESSION, Date.parse('2026-12-16T12:00:00Z'));
    db.prepare('UPDATE jobs SET token=?').run(OLD_JOB_TOKEN);
    mutate?.(db);
  } finally { db.close(); }
  chmodSync(path, 0o400);
  return { path, sha256: sha(readFileSync(path)) };
}

export function pinOf(path) {
  const info = lstatSync(path, { bigint: true });
  return { dev: String(info.dev), ino: String(info.ino), mode: Number(info.mode & 0o777n), mtimeNs: String(info.mtimeNs),
    size: String(info.size), sha256: sha(readFileSync(path)) };
}

export function newCredentials() {
  return { password: randomBytes(32).toString('hex'), signingKey: randomBytes(32).toString('hex'), lineageSecret: randomBytes(32).toString('hex') };
}

export function credentialBytes({ password, signingKey, lineageSecret }) {
  return `${password}\n${signingKey}\n${lineageSecret}\n`;
}

export function layout(root, name) {
  const rollbackDir = join(root, `${name}-rollback`);
  mkdirSync(rollbackDir, { mode: 0o700 });
  return { work: join(root, `${name}-work`), rollbackDir };
}

function collect(processHandle, { stdin, fd3 }) {
  let stdout = '', stderr = '';
  processHandle.stdout.on('data', data => { stdout += data; });
  processHandle.stderr.on('data', data => { stderr += data; });
  return new Promise((resolve, reject) => {
    processHandle.once('error', reject);
    processHandle.once('close', status => resolve({ status, stdout, stderr }));
    if (fd3 !== undefined) processHandle.stdio[3].end(fd3);
    processHandle.stdin.end(stdin ?? '');
  });
}

const childEnv = () => ({ PATH: process.env.PATH, TMPDIR: tmpdir() });

// Library path with optional crash injection (exit status 42, no reply).
export async function runChild({ options, credentials, crashAt = null, command = 'run' }) {
  const handle = spawn(process.execPath, ['--no-warnings', child], { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const out = await collect(handle, { stdin: JSON.stringify({ command, options, crashAt }), fd3: credentials ? credentialBytes(credentials) : '' });
  assert.equal(out.stderr, '');
  if (crashAt) {
    assert.equal(out.status, 42, `crash ${crashAt} did not trigger: ${out.stdout}`);
    assert.equal(out.stdout, '');
    return { result: 'crashed' };
  }
  assert.equal(out.status, 0);
  return JSON.parse(out.stdout);
}

// Real CLI. Credentials only through descriptor 3.
export async function runCli(args, credentials) {
  const handle = spawn(process.execPath, ['--no-warnings', executor, ...args], { env: childEnv(), stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  const out = await collect(handle, { fd3: credentials ? credentialBytes(credentials) : '' });
  assert.equal(out.stderr, '');
  return { status: out.status, output: JSON.parse(out.stdout), raw: out.stdout };
}

export function runOptions(source, paths, extra = {}) {
  return { source: source.path, sourceSha256: source.sha256, installationId: 'posta-lab-installation',
    work: paths.work, rollbackDir: paths.rollbackDir, ...extra };
}
