// Experimental local journal for initial root provisioning. This does not
// attest filesystem durability, prevent a privileged writer or restored copy,
// fence the host, authorize activation, or provide a production entrypoint.
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { buildFreshnessRootInitialBarrier } from './freshness-admin-root-protocol.mjs';

const SQL = 'CREATE TABLE posta_initial_provision (singleton INTEGER PRIMARY KEY CHECK(singleton=1), record TEXT NOT NULL)';
const unavailable = () => new Error('initial provision journal unavailable');
const enabled = () => process.env.NODE_ENV === 'test' && !process.env.AWS_LAMBDA_FUNCTION_NAME;
const digest = value => createHash('sha256').update(value).digest('hex');

function capture(pending, barrier) {
  // This verifies both signed objects, identity continuity and distinctness.
  buildFreshnessRootInitialBarrier(pending, barrier);
  const key = pending.publicKey.export({ type: 'spki', format: 'der' });
  const identityRecord = value => ({ installation: value.binding.installationId, store: value.binding.storeId, generation: value.binding.generationId, epoch: value.binding.epochId, version: value.binding.rootVersion, bindingDigest: value.digest, anchorDigest: value.binding.anchorDigest });
  return JSON.stringify({ format: 1, table: { account: pending.table.account, region: pending.table.region, name: pending.table.tableName, id: pending.table.tableId }, publicKeyDigest: digest(key), pending: identityRecord(pending), barrier: identityRecord(barrier) });
}

// Explicitly initialize a dedicated, otherwise empty, file-backed journal.
// A missing or restored file is never evidence of a first installation.
export function initializeExperimentalInitialJournal(db) {
  if (!enabled() || !(db instanceof DatabaseSync) || db.isTransaction !== false) throw unavailable();
  const files = db.prepare('PRAGMA database_list').all();
  if (files.length !== 1 || files[0].name !== 'main' || typeof files[0].file !== 'string' || !files[0].file) throw unavailable();
  if (db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").get().n !== 0) throw unavailable();
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL');
  db.exec(SQL);
}

export function createExperimentalInitialProvisionJournal({ db, administrator, pending, barrier }) {
  if (!enabled() || !(db instanceof DatabaseSync) || db.isTransaction !== false || typeof administrator?.provision !== 'function' || typeof administrator?.installInitialBarrier !== 'function') throw unavailable();
  const files = db.prepare('PRAGMA database_list').all();
  if (files.length !== 1 || files[0].name !== 'main' || typeof files[0].file !== 'string' || !files[0].file || db.prepare('PRAGMA synchronous').get().synchronous !== 2 || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw unavailable();
  const schema = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  if (schema.length !== 1 || schema[0].type !== 'table' || schema[0].name !== 'posta_initial_provision' || schema[0].sql !== SQL) throw unavailable();
  const expected = capture(pending, barrier);
  let busy = false;
  const check = () => {
    if (!enabled() || !db.isOpen || db.isTransaction !== false || busy || db.prepare('PRAGMA synchronous').get().synchronous !== 2 || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'delete') throw unavailable();
  };
  function recorded() {
    check();
    const rows = db.prepare('SELECT singleton,record FROM posta_initial_provision').all();
    if (rows.length !== 1 || rows[0].singleton !== 1 || rows[0].record !== expected) throw unavailable();
  }
  return Object.freeze({
    async provision() {
      check();
      // The committed record is retained even when dispatch fails or the
      // process is terminated. An existing record never triggers a retry.
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('INSERT INTO posta_initial_provision(singleton,record) VALUES(1,?)').run(expected);
        db.exec('COMMIT');
      } catch { if (db.isTransaction) db.exec('ROLLBACK'); throw unavailable(); }
      busy = true;
      try { return await administrator.provision(pending); }
      finally { busy = false; }
    },
    async installBarrier() {
      recorded();
      busy = true;
      try { return await administrator.installInitialBarrier(pending, barrier); }
      finally { busy = false; }
    },
    inspect() { recorded(); return Object.freeze({ recorded: true, clean: false, admission: false, ack: false }); },
  });
}
