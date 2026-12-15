// Fixture only. Two invocations, each with a fresh process and no inherited
// secret. The three private directories simulate separate custodians on one UID.
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const sha = data => createHash('sha256').update(data).digest('hex');
const root = process.cwd();
const scopes = ['authority', 'archive', 'restore'];
const plan = readFileSync(new URL('../../docs/qa/story-1-1-2-v0-fixture-plan-20261215.json', import.meta.url));
const fixture = readFileSync(new URL('../fixtures/legacy-v0.sql', import.meta.url));
const validate = ok => { if (!ok) throw new Error('fixture_refused'); };

function privatePath(path, directory = false) {
  const stat = lstatSync(path, { bigint: true });
  validate(directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n);
  validate((stat.mode & 0o777n) === (directory ? 0o700n : 0o600n));
  return { device: String(stat.dev), inode: String(stat.ino), size: String(stat.size) };
}

function read(path) {
  privatePath(path);
  return readFileSync(path);
}

function write(path, data) {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  const directory = openSync(dirname(path), 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function aad(attempt, label) {
  return Buffer.from(JSON.stringify(['POSTA_V0_FIXTURE_VAULT_V1', sha(plan), attempt, label]));
}

function seal(key, context, bytes) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(context);
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function unseal(key, context, bytes) {
  validate(bytes.length > 28);
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  cipher.setAAD(context);
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
}

function prepare() {
  validate(scopes.every(scope => readdirSync(scope).length === 0));
  // Only this embedded fixture may be sealed. Never open caller-selected data.
  const db = new DatabaseSync('fixture.sqlite');
  try { db.exec(fixture.toString()); } finally { db.close(); }
  const history = read('fixture.sqlite');
  const key = randomBytes(32);
  const attempt = randomUUID();
  const reference = {
    attempt, plan: sha(plan), source: privatePath('fixture.sqlite'), sourceDigest: sha(history),
    sourceClass: 'LEGACY_UNANCHORED', reviewDays: 30, automaticDeletion: false,
  };
  write('authority/key', key);
  write('authority/attempt', attempt);
  write('archive/history', seal(key, aad(attempt, 'history'), history));
  write('archive/reference', seal(key, aad(attempt, 'reference'), Buffer.from(JSON.stringify(reference))));
}

function recover() {
  validate(readdirSync('restore').length === 0);
  const key = read('authority/key');
  const attempt = read('authority/attempt').toString();
  const reference = JSON.parse(unseal(key, aad(attempt, 'reference'), read('archive/reference')));
  validate(reference.attempt === attempt && reference.plan === sha(plan) &&
    reference.sourceClass === 'LEGACY_UNANCHORED' && reference.reviewDays === 30 && reference.automaticDeletion === false);
  const history = unseal(key, aad(attempt, 'history'), read('archive/history'));
  validate(sha(history) === reference.sourceDigest && String(history.length) === reference.source.size);
  write('restore/history.sqlite', history);
  const receipt = {
    attempt, restoration: randomUUID(), referenceDigest: sha(read('archive/reference')),
    sourceDigest: reference.sourceDigest, restored: privatePath('restore/history.sqlite'),
  };
  write('restore/receipt', seal(key, aad(attempt, 'restored'), Buffer.from(JSON.stringify(receipt))));
}

try {
  process.umask(0o077);
  validate(dirname(root) === realpathSync(tmpdir()) && /^posta-v0-vault-[a-z0-9]{6}$/i.test(basename(root)));
  privatePath(root, true);
  for (const scope of scopes) privatePath(join(root, scope), true);
  validate(sha(plan) === process.argv[3] && sha(fixture) === JSON.parse(plan).fixtureSha256);
  if (process.argv[2] === 'prepare') {
    validate(!existsSync('fixture.sqlite') && readdirSync(root).length === scopes.length);
    prepare();
  } else {
    validate(process.argv[2] === 'recover');
    recover();
  }
  process.stdout.write('fixture_only');
} catch {
  process.stdout.write('closed');
  process.exitCode = 1;
}
