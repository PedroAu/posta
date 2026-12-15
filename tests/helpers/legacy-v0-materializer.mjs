// Story 1.1.2. Only a private synthetic working directory is accepted. No
// caller-selected source, destination, plan, migrations or activation path.
import { createHash } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSyntheticConversionPlan } from './legacy-v0-conversion-seal.mjs';

const root = process.cwd();
const input = 'source.sqlite';
const output = 'candidate.sqlite';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const ensure = ok => { if (!ok) throw new Error('fixture_refused'); };
const exists = name => readdirSync(root).includes(name);
const bytes = value => Buffer.from(JSON.stringify(value));
const crash = (request, phase) => { if (request.crashAt === phase) process.exit(42); };

function identity(name, mode) {
  const info = lstatSync(name, { bigint: true });
  ensure(info.isFile() && info.nlink === 1n && (info.mode & 0o777n) === mode);
  return { device: String(info.dev), inode: String(info.ino) };
}

function snapshot(name) {
  for (const suffix of ['-journal', '-wal', '-shm']) ensure(!exists(name + suffix));
  return { ...identity(name, 0o400n), digest: digest(readFileSync(name)) };
}

function syncDirectory() {
  const folder = openSync(root, 'r');
  try { fsyncSync(folder); } finally { closeSync(folder); }
}

function exclusive(name, data) {
  const fd = openSync(name, 'wx', 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory();
}

function verifyRecord(name, value) {
  identity(name, 0o600n);
  // A visible name alone does not establish that the first writer reached
  // both syncs. Require them again before accepting a recovered record.
  const fd = openSync(name, 'r');
  try {
    ensure(readFileSync(fd).equals(bytes(value)));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  syncDirectory();
}

function checkSourceIdentity(source) {
  ensure(bytes(snapshot(input)).equals(bytes(source)));
}

function insertProjection(db, source, plan, witness) {
  // Reuse only the sealed DDL prefix. The INSERT section never runs here.
  const fixture = readFileSync(new URL('../fixtures/legacy-v0.sql', import.meta.url));
  ensure(digest(fixture) === plan.artifacts['tests/fixtures/legacy-v0.sql']);
  const end = fixture.indexOf('\nINSERT INTO ');
  ensure(end > 0);
  db.exec(fixture.subarray(0, end).toString());
  const replacements = {
    freshSuppressedLocalToken: witness.localToken,
    rotatedPasswordHash: witness.newHash,
    fixedSigningKeyName: 'signing_key',
    freshSigningKey: witness.newKey,
  };
  ensure(Object.values(plan.transformation.sessions).every(([, action]) => action === 'exclude'));
  for (const table of plan.insertionOrder) {
    const columns = plan.source.tables[table].columns;
    const names = columns.map(name => '"' + name + '"').join(',');
    const rows = source.prepare(`SELECT ${names} FROM main."${table}"`).all();
    ensure(rows.length === plan.source.tables[table].rows);
    const insert = db.prepare(`INSERT INTO "${table}" (${names}) VALUES (${columns.map(() => '?').join(',')})`);
    for (const row of rows) {
      const values = columns.map(name => {
        const [, action] = plan.transformation[table][name];
        if (action === 'retain') return row[name];
        ensure(Object.hasOwn(replacements, action));
        return replacements[action];
      });
      ensure(insert.run(...values).changes === 1);
    }
  }
}

async function build(source, plan, request) {
  const { applyUp, loadMigrations } = await import('../../server/migrations/runner.mjs');
  const migrations = await loadMigrations();
  ensure(migrations.length === plan.destination.migrations.length &&
    migrations.every((m, i) => m.checksum === plan.artifacts[plan.destination.migrations[i]]));
  // Kill only this child around the runner's COMMIT for the crash vectors.
  class FixtureDB extends DatabaseSync {
    exec(sql) {
      if (sql === 'COMMIT') crash(request, 'before-migration-commit');
      super.exec(sql);
      if (sql === 'COMMIT') crash(request, 'after-migration-commit');
    }
  }
  exclusive(output, Buffer.alloc(0));
  const created = identity(output, 0o600n);
  const db = new FixtureDB(output);
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    insertProjection(db, source, plan, request.witness);
    crash(request, 'before-projection-commit');
    db.exec('COMMIT;');
    crash(request, 'after-projection-commit');
    const applied = applyUp({ db, databasePath: join(root, output), migrations,
      now: new Date(plan.destination.appliedAt), backupDirectory: join(root, 'backups'),
      env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
    ensure(applied.changed && applied.applied.length === 18);
  } finally { db.close(); }
  ensure(bytes(created).equals(bytes(identity(output, 0o600n))));
  chmodSync(output, 0o400);
  checkSourceIdentity(request.source);
}

async function run(request) {
  process.umask(0o077);
  const stat = lstatSync(root);
  ensure(dirname(root) === realpathSync(tmpdir()) && /^posta-v0-materialize-[a-z0-9]{6}$/i.test(basename(root)) &&
    stat.isDirectory() && (stat.mode & 0o777) === 0o700 && process.argv.length === 2);
  ensure(['create', 'reconcile'].includes(request.action) &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(request.attempt));
  const contract = await openSyntheticConversionPlan();
  const { newPassword, newHash, newKey, localToken } = request.witness;
  const { verifyPasswordCredentialSync } = await import('../../server/password-credential.mjs');
  const fresh = [newPassword, newKey, localToken];
  ensure(fresh.every(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) &&
    new Set(fresh).size === 3 && typeof newHash === 'string' && /^[a-f0-9]{32}:[a-f0-9]{128}$/.test(newHash) &&
    verifyPasswordCredentialSync(newPassword, newHash));
  checkSourceIdentity(request.source);
  const source = new DatabaseSync(input, { readOnly: true });
  try {
    source.exec('PRAGMA query_only=ON; BEGIN');
    ensure(contract.checkSource(source) && !fresh.includes(source.prepare('SELECT value FROM meta').get().value) &&
      !verifyPasswordCredentialSync(newPassword, source.prepare('SELECT password FROM users').get().password));
    const intent = {
      attempt: request.attempt, source: request.source, plan: contract.sha256,
      worker: digest(readFileSync(new URL(import.meta.url))),
      witnessDigest: digest(bytes([newHash, newKey, localToken])),
    };
    const creating = request.action === 'create' && !exists('intent.json');
    if (creating) {
      ensure(readdirSync(root).length === 1);
      exclusive('intent.json', bytes(intent));
      crash(request, 'after-intent');
      await build(source, contract.plan, request);
      crash(request, 'before-prepared');
      exclusive('prepared.json', bytes({ intent: digest(bytes(intent)), target: snapshot(output) }));
      crash(request, 'after-prepared');
    }
    verifyRecord('intent.json', intent);
    if (!exists('prepared.json')) return 'partial';
    const receipt = { intent: digest(bytes(intent)), target: snapshot(output) };
    verifyRecord('prepared.json', receipt);
    // A process that lost the response must repeat the read-only audit, even
    // if a previous verifier wrote a receipt. Never resume a partial write.
    const target = new DatabaseSync(output, { readOnly: true });
    try {
      target.exec('PRAGMA query_only=ON; BEGIN');
      ensure(contract.checkDestination(source, target, request.witness));
    } finally { target.close(); }
    checkSourceIdentity(request.source);
    ensure(bytes(receipt.target).equals(bytes(snapshot(output))));
    const confirmation = { prepared: digest(bytes(receipt)), result: 'synthetic_only' };
    if (!exists('verified.json')) {
      crash(request, 'before-verified');
      try { exclusive('verified.json', bytes(confirmation)); } catch (error) {
        // Another reader can complete the same audit concurrently. The
        // winner's record must still match this exact attempt below.
        if (error.code !== 'EEXIST') throw error;
      }
      crash(request, 'after-verified');
    }
    verifyRecord('verified.json', confirmation);
    return creating ? 'created' : 'reconciled';
  } finally { source.close(); }
}

let result = 'closed';
try { result = await run(JSON.parse(readFileSync(0, 'utf8'))); } catch { result = 'closed'; }
process.stdout.write(JSON.stringify({ result, state: 'UNKNOWN', migrationSourceEligible: false,
  activationPermitted: false, selection: false, ack: false, send: false }));
