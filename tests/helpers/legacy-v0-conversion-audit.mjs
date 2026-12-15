// Read-only checks independent of the compiled write operations. The fixture
// harness compares SQLite storage classes, bytes, row grouping and multiplicity.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mainCheckpointMigrationCatalogue } from '../../server/intake/main-checkpoint-migration-catalogue.mjs';
import { verifyPasswordCredentialSync } from '../../server/password-credential.mjs';
import { findSessionUser } from '../../server/session-identity.mjs';
import { inspectSyntheticV0, parseColumnMap, typedSyntheticBags } from './legacy-v0-synthetic-harness.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const read = path => readFileSync(new URL('../../docs/qa/story-1-1-2-v0-' + path, import.meta.url), 'utf8');
const inventory = JSON.parse(read('0018-inventory-20261204.json'));
const map = parseColumnMap(read('column-map-candidate-20261204.csv'));
const fixed = map.filter(row => row.source_table !== 'users' || row.source_column !== 'password');
const retained = fixed.filter(row => !['sessions', 'meta'].includes(row.source_table) &&
  !(row.source_table === 'jobs' && row.source_column === 'token'));
const now = Date.parse('2026-12-15T12:00:00Z');
const session = 'active-synthetic-session';
const previous = 'prior-synthetic-password';
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function isolated(db) {
  return !db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get() &&
    db.prepare('PRAGMA database_list').all().every(row => ['temp', 'main'].includes(row.name));
}

function exactText(db, field, table, value) {
  return typeof value === 'string' && !!db.prepare(
    `SELECT 1 FROM "${table}" WHERE typeof("${field}")='text' AND CAST("${field}" AS BLOB)=CAST(? AS BLOB)`
  ).get(value);
}

export function matchesSource(plan, db) {
  if (!isolated(db) || inspectSyntheticV0(db, inventory, map).sourceClass !== 'LEGACY_UNANCHORED' ||
      !equal(typedSyntheticBags(db, fixed), plan.source.fixedExceptPassword)) return false;
  const saved = db.prepare('SELECT password FROM users').get().password;
  return /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(saved) && exactText(db, 'password', 'users', saved) &&
    verifyPasswordCredentialSync(previous, saved) && findSessionUser(db, session, now)?.id === 'user-fixture';
}

function matchesStructure(db, target) {
  if (!isolated(db) || db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' ||
      db.prepare('PRAGMA foreign_key_check').get() ||
      sha(JSON.stringify(mainCheckpointMigrationCatalogue(db))) !== target.catalogue) return false;
  // The normalized catalogue omits the migration ledger. Include all raw DDL.
  const objects = db.prepare(`SELECT type,name,tbl_name,CAST(sql AS BLOB) sql
    FROM main.sqlite_schema ORDER BY type,name`).all().map(row => ({
    type: row.type, name: row.name, table: row.tbl_name, sqlSha256: row.sql === null ? null : sha(row.sql),
  }));
  if (sha(JSON.stringify(objects)) !== target.rawObjects) return false;
  for (const [name, { rows, columns }] of Object.entries(target.tables)) {
    if (db.prepare(`SELECT count(*) n FROM "${name}"`).get().n !== rows) return false;
    if (!Object.hasOwn(target.derived, name)) continue;
    const checks = columns.map(c => `typeof("${c}")=? AND CAST("${c}" AS BLOB)=CAST(? AS BLOB)`);
    const query = db.prepare(`SELECT count(*) n FROM "${name}" WHERE ${checks.join(' AND ')}`);
    if (target.derived[name].length !== rows || !target.derived[name].every(values =>
      query.get(...values.flatMap(v => [typeof v === 'string' ? 'text' : 'integer', String(v)])).n === 1)) return false;
  }
  return true;
}

export function matchesDestination(plan, source, db, witness) {
  if (!matchesSource(plan, source) || !matchesStructure(db, plan.destination) || retained.length !== 46 ||
      !equal(typedSyntheticBags(source, retained), typedSyntheticBags(db, retained)) ||
      findSessionUser(db, session, now)) return false;
  const { newHash, newPassword, newKey, localToken } = witness;
  const priorHash = source.prepare('SELECT password FROM users').get().password;
  const hex = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
  const priorKey = source.prepare('SELECT value FROM meta').get().value;
  return hex(newKey) && hex(localToken) && newKey !== priorKey && localToken !== priorKey &&
    newKey !== localToken && typeof newPassword === 'string' && newPassword.length > 0 &&
    Array.from(newPassword).length <= 200 && newPassword !== priorHash && newPassword !== newKey && newPassword !== localToken && newPassword !== priorKey &&
    newPassword !== session && newPassword !== source.prepare('SELECT token FROM jobs').get().token &&
    exactText(db, 'key', 'meta', 'signing_key') && exactText(db, 'value', 'meta', newKey) &&
    exactText(db, 'token', 'jobs', localToken) && exactText(db, 'password', 'users', newHash) &&
    /^[0-9a-f]{32}:[0-9a-f]{128}$/.test(newHash) &&
    !verifyPasswordCredentialSync(newPassword, priorHash) && !verifyPasswordCredentialSync(previous, newHash) &&
    verifyPasswordCredentialSync(newPassword, newHash);
}
