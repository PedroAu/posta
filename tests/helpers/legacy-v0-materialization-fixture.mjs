// Private test custodian. Creates the only admitted V0 variant and retains
// attempt identity and replacement material outside the converting process.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { hashPasswordCredential } from '../../server/password-credential.mjs';

const worker = fileURLToPath(new URL('./legacy-v0-materializer.mjs', import.meta.url));
const fresh = () => randomBytes(32).toString('hex');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function createConversionAttempt(t) {
  const dir = mkdtempSync(join(tmpdir(), 'posta-v0-materialize-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'source.sqlite');
  const fixture = readFileSync(new URL('../fixtures/legacy-v0.sql', import.meta.url));
  assert.equal(sha(fixture), '7e931d95f31383a300d5d4034555366e385838a56b3e2e26ac4ab028d4e7ed82');
  const db = new DatabaseSync(path);
  try {
    db.exec(fixture.toString());
    db.prepare('UPDATE users SET password=?').run(hashPasswordCredential('prior-synthetic-password'));
    db.prepare('UPDATE meta SET value=?').run('ab'.repeat(32));
    db.prepare("UPDATE sessions SET token='active-synthetic-session',expires=?").run(Date.parse('2026-12-16T12:00:00Z'));
  } finally { db.close(); }
  chmodSync(path, 0o400);
  const stat = lstatSync(path, { bigint: true });
  const newPassword = fresh();
  return {
    dir, attempt: randomUUID(),
    source: { device: String(stat.dev), inode: String(stat.ino), digest: sha(readFileSync(path)) },
    witness: { newPassword, newHash: hashPasswordCredential(newPassword), newKey: fresh(), localToken: fresh() },
  };
}

export async function runConversion({ dir, attempt, source, witness }, action = 'create', crashAt = null) {
  const child = spawn(process.execPath, ['--no-warnings', worker], {
    cwd: dir, env: { TMPDIR: tmpdir(), PATH: process.env.PATH },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', data => { stdout += data; });
  child.stderr.on('data', data => { stderr += data; });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
    child.stdin.end(JSON.stringify({ attempt, source, witness, action, crashAt }));
  });
  assert.ok(!stderr);
  if (status === 42 && crashAt !== null && stdout === '') return { result: 'crashed' };
  assert.equal(status, 0);
  const outcomes = ['created', 'reconciled', 'partial', 'closed'];
  for (const result of outcomes) {
    const expected = { result, state: 'UNKNOWN', migrationSourceEligible: false,
      activationPermitted: false, selection: false, ack: false, send: false };
    if (stdout === JSON.stringify(expected)) return expected;
  }
  throw new Error('unexpected_materializer_output');
}
