// Story 1.1.2. Read-only child for a fixed synthetic pair. No converter,
// metadata bootstrap, operational store, new lineage or selection.
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mainCheckpointMigrationCatalogue } from '../../server/intake/main-checkpoint-migration-catalogue.mjs';
import { verifyPasswordCredentialSync } from '../../server/password-credential.mjs';
import { findSessionUser } from '../../server/session-identity.mjs';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './legacy-v0-synthetic-harness.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const inventory = JSON.parse(read('../../docs/qa/story-1-1-2-v0-0018-inventory-20261204.json'));
const map = parseColumnMap(read('../../docs/qa/story-1-1-2-v0-column-map-candidate-20261204.csv'));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const now = Date.parse('2026-12-15T12:00:00Z');
const oldPassword = 'prior-synthetic-password';
const oldSession = 'active-synthetic-session';
const keyQuery = "SELECT value FROM meta WHERE key='signing_key'";
const passwordQuery = "SELECT password FROM users WHERE id='user-fixture'";

// Derive the retained projection from the inventory, independently of
// candidate writes. The other seven columns have explicit checks below.
const retained = inventory.source.tables.flatMap(table => table.columns.map(column => ({
  source_table: table.name, source_column: column.name,
}))).filter(row => !['sessions', 'meta'].includes(row.source_table) &&
  !['users.password', 'jobs.token'].includes(row.source_table + '.' + row.source_column));

function exactText(db, query, expected) {
  return typeof expected === 'string' && db.prepare(
    'SELECT 1 FROM (' + query + ') WHERE typeof(v)=\'text\' AND CAST(v AS BLOB)=CAST(? AS BLOB)'
  ).get(expected) !== undefined;
}

function matchesFixedPopulation(source) {
  const reference = new DatabaseSync(':memory:');
  try {
    const sql = read('../fixtures/legacy-v0.sql');
    if (digest(sql) !== inventory.fixtureSha256) return false;
    reference.exec(sql);
    reference.prepare('UPDATE meta SET value=?').run('ab'.repeat(32));
    reference.prepare('UPDATE sessions SET token=?,expires=?').run(oldSession, now + 86_400_000);
    // The salt is random. The credential itself is checked by authentication.
    const stable = map.filter(row => row.source_table !== 'users' || row.source_column !== 'password');
    return JSON.stringify(typedSyntheticBags(reference, stable)) === JSON.stringify(typedSyntheticBags(source, stable));
  } finally { reference.close(); }
}

function inspect(source, target, witness) {
  if (inspectSyntheticV0(source, inventory, map).sourceClass !== 'LEGACY_UNANCHORED' ||
      !matchesFixedPopulation(source) ||
      !verifyPasswordCredentialSync(oldPassword, source.prepare(passwordQuery).get()?.password) ||
      findSessionUser(source, oldSession, now)?.id !== 'user-fixture') return 'source';
  if (digest(JSON.stringify(mainCheckpointMigrationCatalogue(target))) !== inventory.destinationCataloguePin ||
      target.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      target.prepare('PRAGMA foreign_key_check').get()) return 'catalogue';
  if (retained.length !== 46 ||
      JSON.stringify(typedSyntheticBags(source, retained)) !== JSON.stringify(typedSyntheticBags(target, retained))) {
    return 'history';
  }
  for (const table of inventory.destination.tables) {
    const count = target.prepare('SELECT COUNT(*) AS n FROM "' + table.name + '"').get().n;
    if (table.name !== 'sessions' && count !== table.rowCount) return 'population';
  }
  if (!target.prepare(`SELECT 1 FROM campaign_queue_campaign_counts
        WHERE tenant='tenant-fixture' AND campaign='campaign-fixture' AND mode='local'
          AND total=1 AND queued=0 AND processing=0 AND staged=0`).get() ||
      !target.prepare(`SELECT 1 FROM campaign_queue_control_state WHERE tenant='tenant-fixture'
          AND campaign='campaign-fixture' AND version=0 AND status='paused'`).get() ||
      !target.prepare("SELECT 1 FROM campaign_queue_quota WHERE scope='global' AND pending_ses=0").get()) return 'queue';
  if (target.prepare('SELECT 1 FROM sessions LIMIT 1').get() ||
      findSessionUser(target, oldSession, now)) return 'session';
  const saved = target.prepare(passwordQuery).get()?.password;
  if (verifyPasswordCredentialSync(witness.newPassword, source.prepare(passwordQuery).get()?.password) ||
      verifyPasswordCredentialSync(oldPassword, saved) ||
      !verifyPasswordCredentialSync(witness.newPassword, saved) ||
      !exactText(target, 'SELECT password AS v FROM users', witness.newHash)) return 'password';
  if (!/^[a-f0-9]{64}$/.test(witness.newKey) || source.prepare(keyQuery).get().value === witness.newKey ||
      !exactText(target, "SELECT value AS v FROM meta WHERE key='signing_key'", witness.newKey)) return 'key';
  // Only the suppressed local job in this fixture. No real unsubscribe link.
  if (!/^[a-f0-9]{64}$/.test(witness.localToken) ||
      source.prepare('SELECT 1 FROM jobs WHERE token=?').get(witness.localToken) ||
      !exactText(target, "SELECT token AS v FROM jobs WHERE mode='local' AND status='suppressed'", witness.localToken)) {
    return 'local_job_token';
  }
  return 'matched';
}

function compare({ dir, witness, receipt }) {
  if (!witness || !receipt || witness.attempt !== 'attempt-fixture' || witness.generation !== 'candidate-fixture' ||
      witness.attempt !== receipt.attempt || witness.generation !== receipt.generation ||
      witness.sourceDigest !== receipt.sourceDigest || witness.targetDigest !== receipt.targetDigest) return 'custody';
  if (dirname(resolve(dir)) !== resolve(tmpdir()) || !/^posta-v0-recovery-[A-Za-z0-9]{6}$/.test(basename(dir)) ||
      !lstatSync(dir).isDirectory()) return 'location';
  const paths = ['legacy.sqlite', 'candidate.sqlite'].map(file => join(dir, file));
  if (paths.some(path => !lstatSync(path).isFile() ||
      ['-wal', '-shm', '-journal'].some(suffix => existsSync(path + suffix)))) return 'files';
  if (digest(readFileSync(paths[0])) !== witness.sourceDigest) return 'source_bytes';
  const source = new DatabaseSync(paths[0], { readOnly: true });
  try {
    const target = new DatabaseSync(paths[1], { readOnly: true });
    try {
      const result = inspect(source, target, witness);
      if (result !== 'matched') return result;
      return digest(readFileSync(paths[1])) === witness.targetDigest ? 'matched' : 'target_bytes';
    } finally { target.close(); }
  } finally { source.close(); }
}

// The parent represents the private custodian. Only a reason code and
// closed gates may leave this process, including for unreadable databases.
let result = 'unreadable';
try {
  result = compare(JSON.parse(readFileSync(0, 'utf8')));
} catch {
  result = 'unreadable';
}
process.stdout.write(JSON.stringify({
  result, state: 'UNKNOWN', planSealed: false,
  migrationSourceEligible: false, activationPermitted: false, ack: false, send: false,
}));
