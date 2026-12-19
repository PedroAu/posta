#!/usr/bin/env node
// Story 1.1.2 · Lote E6. Offline executor V0 -> 0018 -> first V2 generation
// -> 0019 candidate. The source copy is only ever opened read-only; every
// write happens in a private work directory on a clone verified by SHA-256.
// New credentials come from an operator-provided descriptor or the terminal,
// never from argv, environment or output. No selection, activation, ACK or
// send: the candidate keeps state UNKNOWN until E4/E5/E7 and Pedro decide.
// Operate with `ulimit -c 0` (no core dumps holding the credentials). The work
// directory keeps V0 data and legacy credentials (v0-clone.sqlite, and during
// conversion staging/migration-backups): keep it 0700 on an encrypted volume
// until the custody decision, then destroy the volume or directory.
import { createHash, createHmac, hkdfSync, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, rmSync, unlinkSync, writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { REVISION_IDENTITY_SCHEMA_PINS } from '../server/campaign-revision-identity-schema-compiled.mjs';
import { macV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import {
  authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier, createMainCheckpointV2JournalHeadVerifier,
} from '../server/intake/freshness-journal-verifier.mjs';
import { FRESHNESS_JOURNAL_SCHEMA } from '../server/intake/journal-schema.mjs';
import { mainCheckpointMigrationCatalogue } from '../server/intake/main-checkpoint-migration-catalogue.mjs';
import {
  closeMainCheckpointV2, deriveMainCheckpointV2Key, inspectMainCheckpointV2Catalogue, mainCheckpointV2Identity,
  rebuildInstalledMainCheckpointV2, scanMainCheckpointV2Table,
} from '../server/intake/main-checkpoint-v2.mjs';
import { installMainChangeCaptureV2 } from '../server/intake/main-checkpoint-v2-change-capture.mjs';
import {
  closeMainCheckpointV2Gateway, describeMainCheckpointV2Gateway, openMainCheckpointV2Gateway,
} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import { installOrderedIndexSchemaV2 } from '../server/intake/ordered-index-v2.mjs';
import {
  applyPersistentRowChangesV2, auditPersistentRowMultisetV2, closePersistentRowMultisetV2,
  initializePersistentRowMultisetV2, installPersistentRowMultisetSchemaV2, openPersistentRowMultisetV2,
} from '../server/intake/persistent-row-multiset-v2.mjs';
import { buildScheduleIndexesV2 } from '../server/intake/schedule-index-catalogue-v2.mjs';
import { checkpointBusinessCatalogueHashV2 } from '../server/intake/stage-revision-identity-schema-v2.mjs';
import { applyUp, loadMigrations, readAppliedMigrations, validateMigrationHistory } from '../server/migrations/runner.mjs';
import { verifyPasswordCredentialSync } from '../server/password-credential.mjs';
import { findSessionUser } from '../server/session-identity.mjs';
import { describeMainReceiptMigrationPlan, openMainReceiptMigrationScratch } from './main-checkpoint-receipt-migration-plan.mjs';

export const EXECUTOR_PROTOCOL = 'POSTA_V0_MIGRATION_EXECUTOR_V1';
export const ROLLBACK_PROTOCOL = 'POSTA_V0_ROLLBACK_REFERENCE_V1';
export const PHASES = Object.freeze(['clone', 'reference', 'convert', 'genesis', 'project', 'complete']);
// Physical V0 catalogue: sqlite_schema objects plus table_xinfo of every
// table, identical to docs/qa/story-1-1-2-v0-0018-inventory-20261204.json.
export const V0_CATALOGUE_SHA256 = '3a5be7ec693c7148b798ffa4a59ad67bc170c1a6bac0af484eb8ad1e918a02eb';
// 0018 destination pins of the sealed conversion plan (15/12).
export const DESTINATION_CATALOGUE_SHA256 = '73448b5fa1f7817f11bb7e3cf4f335429775e4da535b9c798aeea03ec942e4af';
export const DESTINATION_RAW_OBJECTS_SHA256 = '46bf0f3c5dc455f23e6f03bf02d4a779778aecc67bc24c0fe5383ba111e92278';
export const INSERTION_ORDER = Object.freeze(['tenants', 'users', 'contacts', 'suppressions', 'entities', 'jobs',
  'job_feedback', 'provider_events', 'meta']);
// Same decisions as the sealed plan: sessions excluded, password rotated,
// meta replaced by the new signing key, every job token replaced.
export const REPLACED = Object.freeze({
  'users.password': 'rotatedPasswordHash', 'jobs.token': 'freshSuppressedLocalToken',
  'meta.key': 'fixedSigningKeyName', 'meta.value': 'freshSigningKey',
});
// Only the value domains @po approved for the fixed sample. A different
// population needs a separately reviewed policy file pinned by SHA-256.
export const DEFAULT_POPULATION_POLICY = Object.freeze({
  protocol: 'POSTA_V0_POPULATION_POLICY_V1',
  domains: Object.freeze({
    'contacts.status': Object.freeze(['unsubscribed']), 'jobs.status': Object.freeze(['suppressed']),
    'entities.kind': Object.freeze(['campaigns']), 'job_feedback.status': Object.freeze(['complained']),
    'provider_events.type': Object.freeze(['Complaint']),
  }),
});
const POLICY_VERSION = 'v0-exec-1';
export const MIN_EMBEDDED_SECRET = 8;
export const MIN_LEGACY_SECRET = 32;
const LEGACY_SECRET_COLUMNS = Object.freeze([['sessions', 'token'], ['jobs', 'token'], ['meta', 'value'], ['users', 'password']]);
const ARTIFACTS = Object.freeze({
  clone: 'v0-clone.sqlite', convert: 'main-0018-converted.sqlite', genesis: 'main-0018-v2.sqlite', project: 'main-0019.sqlite',
});
const WORK_NAMES = new Set(['executor.lock', 'executor.lock-journal', 'staging', 'intent.json',
  ...PHASES.map(phase => `${phase}.json`), ...Object.values(ARTIFACTS)]);
const FLAGS = Object.freeze({ state: 'UNKNOWN', authorityVerified: false, activationPermitted: false,
  migrationSourceEligible: false, selection: false, ack: false, send: false });
const headFields = ['position', 'version', 'commitment', 'snapshot'];
const hex64 = /^[0-9a-f]{64}$/;
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const identityPattern = /^[A-Za-z0-9._-]{1,128}$/;
const noFollow = constants.O_NOFOLLOW;
const sha = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Buffer.from(`${JSON.stringify(value)}\n`);
const quote = name => { if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) refuse('identifier_unsupported'); return `"${name}"`; };

export class Refusal extends Error {
  constructor(code) { super(code); this.name = 'Refusal'; this.code = code; }
}
function refuse(code) { throw new Refusal(code); }
function ensure(ok, code) { if (!ok) refuse(code); }

// ---------------------------------------------------------------- files

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function exists(path) {
  try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function requireNoSidecars(path, code) {
  for (const suffix of ['-wal', '-shm', '-journal']) ensure(!exists(path + suffix), code);
}

function digestFd(fd) {
  const hash = createHash('sha256'), block = Buffer.alloc(1 << 20);
  let offset = 0;
  for (let count; (count = readSync(fd, block, 0, block.length, offset)) > 0; offset += count) hash.update(block.subarray(0, count));
  return { sha256: hash.digest('hex'), size: offset };
}

// Pin a regular file by descriptor without following links. The metadata is
// compared before and after hashing so a concurrent writer is detected.
export function pinFile(path, code = 'file_unavailable') {
  ensure(isAbsolute(path), code);
  let fd;
  try { fd = openSync(path, constants.O_RDONLY | noFollow); } catch { refuse(code); }
  try {
    const before = fstatSync(fd, { bigint: true }), named = lstatSync(path, { bigint: true });
    ensure(before.isFile() && named.isFile() && before.dev === named.dev && before.ino === named.ino && before.nlink === 1n, code);
    requireNoSidecars(path, code);
    const { sha256, size } = digestFd(fd);
    const after = fstatSync(fd, { bigint: true });
    ensure(after.size === before.size && BigInt(size) === after.size && after.mtimeNs === before.mtimeNs &&
      after.ctimeNs === before.ctimeNs, code);
    return Object.freeze({ path, dev: String(before.dev), ino: String(before.ino), size: String(before.size),
      mtimeNs: String(before.mtimeNs), mode: (Number(before.mode) & 0o777).toString(8), sha256 });
  } finally { closeSync(fd); }
}

function samePin(a, b, fields = ['path', 'dev', 'ino', 'size', 'mtimeNs', 'sha256']) {
  return fields.every(field => a?.[field] === b?.[field]);
}

function writeExclusive(path, bytes, mode) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, mode);
  try {
    for (let offset = 0; offset < bytes.length;) offset += writeSync(fd, bytes, offset, bytes.length - offset);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

// Atomic immutable record: temporary name, fsync, rename, fsync directory.
// A record either exists completely or not at all after any crash.
function writeRecordAtomic(directory, name, value, tmpDirectory = directory) {
  const bytes = canonical(value), final = join(directory, name);
  if (exists(final)) {
    ensure(readFileSync(final).equals(bytes), 'record_divergent');
    return bytes;
  }
  const temporary = join(tmpDirectory, `.${name}.tmp`);
  if (exists(temporary)) unlinkSync(temporary);
  writeExclusive(temporary, bytes, 0o400);
  ensure(!exists(final), 'record_divergent');
  renameSync(temporary, final);
  syncDirectory(directory);
  if (tmpDirectory !== directory) syncDirectory(tmpDirectory);
  return bytes;
}

function readRecord(directory, name) {
  const path = join(directory, name);
  if (!exists(path)) return null;
  const info = lstatSync(path);
  ensure(info.isFile() && info.nlink === 1 && (info.mode & 0o777) === 0o400, 'record_unavailable');
  const bytes = readFileSync(path);
  let value;
  try { value = JSON.parse(bytes); } catch { refuse('record_unavailable'); }
  ensure(canonical(value).equals(bytes), 'record_unavailable');
  return { value, sha256: sha(bytes) };
}

function privateDirectory(path, code) {
  ensure(isAbsolute(path), code);
  const info = lstatSync(path, { throwIfNoEntry: false });
  ensure(info?.isDirectory() && realpathSync(path) === path && (info.mode & 0o777) === 0o700 &&
    info.uid === process.getuid(), code);
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function readOnlyDatabase(path) {
  const url = pathToFileURL(path);
  url.search = '?mode=ro&immutable=1';
  const db = new DatabaseSync(url, { readOnly: true });
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  return db;
}

function sealFile(path) {
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try { fchmodSync(fd, 0o400); fsyncSync(fd); } finally { closeSync(fd); }
  syncDirectory(dirname(path));
}

// ---------------------------------------------------------------- credentials

function zero(...buffers) { for (const buffer of buffers) buffer?.fill?.(0); }

// Three LF-terminated lines: new password, new signing key (64 hex) and the
// lineage secret (64 hex) from which the V2 integrity keys are derived.
export function parseCredentialBytes(bytes) {
  const text = Buffer.from(bytes).toString('utf8');
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n');
  ensure(lines.length === 3, 'credentials_malformed');
  const [password, signingKey, lineageSecret] = lines;
  const points = Array.from(password);
  ensure(points.length >= 12 && points.length <= 200 && points.every(char => char.codePointAt(0) >= 0x20 && char.codePointAt(0) !== 0x7f) &&
    password.trim() === password, 'credentials_malformed');
  ensure(hex64.test(signingKey) && hex64.test(lineageSecret) && signingKey !== lineageSecret &&
    password !== signingKey && password !== lineageSecret, 'credentials_malformed');
  return Object.freeze({ password, signingKey, lineageSecret });
}

export function readCredentialsFromFd(fd) {
  ensure(Number.isSafeInteger(fd) && fd >= 3, 'credentials_fd_invalid');
  let bytes;
  try {
    const info = fstatSync(fd);
    ensure(!info.isDirectory(), 'credentials_fd_invalid');
    bytes = readFileSync(fd);
  } catch (error) {
    if (error instanceof Refusal) throw error;
    refuse('credentials_fd_invalid');
  } finally { try { closeSync(fd); } catch { /* already closed */ } }
  try { return parseCredentialBytes(bytes); } finally { zero(bytes); }
}

// Raw-mode line reader shared by all prompts: a multi-line paste is queued
// line by line (CR, LF or CRLF), Ctrl-C/Ctrl-D/EOF/error abort without hanging.
function ttyLines(tty) {
  const queue = [], waiters = [];
  let current = '', closed = null, lastCR = false;
  const settle = () => {
    while (waiters.length && (queue.length || closed)) {
      const waiter = waiters.shift();
      if (closed) waiter.reject(closed); else waiter.resolve(queue.shift());
    }
  };
  const abort = () => { closed ??= new Refusal('ceremony_aborted'); queue.length = 0; current = ''; settle(); };
  const onData = chunk => {
    for (const char of chunk.toString('utf8')) {
      if (closed) break;
      if (char === '\n' && lastCR) { lastCR = false; continue; }
      lastCR = char === '\r';
      if (char === '\r' || char === '\n') { queue.push(current); current = ''; }
      else if (char === '\u0003' || (char === '\u0004' && !current)) abort();
      else if (char === '\u007f' || char === '\b') current = Array.from(current).slice(0, -1).join('');
      else if (char !== '\u0004') current += char;
    }
    settle();
  };
  tty.on('data', onData);
  for (const event of ['end', 'close', 'error']) tty.on(event, abort);
  return {
    next: () => new Promise((resolve, reject) => { waiters.push({ resolve, reject }); settle(); }),
    close() {
      tty.off('data', onData);
      for (const event of ['end', 'close', 'error']) tty.off(event, abort);
      queue.length = 0;
      current = '';
    },
  };
}

// Interactive ceremony on the controlling terminal. Nothing is echoed; every
// value is entered twice, so a mistyped key or secret never reaches the run.
export async function readCredentialsInteractive() {
  const { ReadStream, WriteStream } = await import('node:tty');
  let inFd, outFd;
  try { inFd = openSync('/dev/tty', 'r'); outFd = openSync('/dev/tty', 'w'); } catch { refuse('ceremony_requires_terminal'); }
  const input = new ReadStream(inFd), output = new WriteStream(outFd);
  input.setRawMode(true);
  input.resume();
  const lines = ttyLines(input);
  const ask = async question => { output.write(question); const value = await lines.next(); output.write('\r\n'); return value; };
  const twice = async (label, code) => {
    const value = await ask(`${label}: `);
    ensure(value === await ask(`Repita ${label.toLowerCase()}: `), code);
    return value;
  };
  try {
    const password = await twice('Nova senha do titular', 'ceremony_password_mismatch');
    const signingKey = await twice('Nova chave operacional (64 hex)', 'ceremony_key_mismatch');
    const lineageSecret = await twice('Segredo da nova linhagem (64 hex)', 'ceremony_secret_mismatch');
    const bytes = Buffer.from(`${password}\n${signingKey}\n${lineageSecret}\n`);
    try { return parseCredentialBytes(bytes); } finally { zero(bytes); }
  } finally {
    lines.close();
    try { input.setRawMode(false); } catch { /* terminal already gone */ }
    input.destroy();
    output.destroy();
  }
}

function assertNotExposed(credentials, argv, env) {
  const secrets = [credentials.password, credentials.signingKey, credentials.lineageSecret];
  const places = [...argv, ...Object.values(env ?? {}).filter(value => typeof value === 'string')];
  ensure(!places.some(place => secrets.some(secret => place.includes(secret))), 'credential_exposed');
}

// Everything secret-dependent is derived from the lineage secret and the
// attempt, so a resumed or repeated run reproduces the same bytes.
function derive(credentials, attempt) {
  const secret = Buffer.from(credentials.lineageSecret, 'hex');
  const hk = (label, length) => Buffer.from(hkdfSync('sha256', secret, Buffer.from(attempt), `posta/v0-executor/v1/${label}`, length));
  const id = label => {
    const bytes = hk(`id/${label}`, 16);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const h = bytes.toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  const salt = hk('password-salt', 16).toString('hex');
  const derived = scryptSync(credentials.password, salt, 64);
  const passwordHash = `${salt}:${derived.toString('hex')}`;
  zero(derived);
  const tokenKey = hk('job-token', 32);
  const keys = { k18: hk('integrity/0018', 32), k19: hk('integrity/0019', 32) };
  zero(secret);
  ensure(!timingSafeEqual(keys.k18, keys.k19), 'credentials_malformed');
  return {
    passwordHash, keys, tokenKey,
    jobToken: jobId => createHmac('sha256', tokenKey).update(String(jobId)).digest('hex'),
    ids: { gen18: id('generation/0018'), ep18: id('epoch/0018'), gen19: id('generation/0019'), ep19: id('epoch/0019') },
    ceremony: sha(canonical(['posta/v0-executor/ceremony/v1', passwordHash, sha(credentials.signingKey), sha(credentials.lineageSecret)])),
    close() { zero(keys.k18, keys.k19, tokenKey); },
  };
}

// ---------------------------------------------------------------- V0 classification

export function v0CatalogueSha256(db) {
  const objects = db.prepare('SELECT type,name,tbl_name,sql FROM main.sqlite_schema ORDER BY type,name,tbl_name').all()
    .map(row => [row.type, row.name, row.tbl_name, row.sql === null ? null : sha(row.sql)]);
  const tables = objects.filter(row => row[0] === 'table').map(row => row[1]).sort();
  const columns = tables.map(table => [table, db.prepare(`PRAGMA main.table_xinfo(${quote(table)})`).all()
    .map(row => [row.name, row.type, row.notnull, row.pk, row.hidden, row.dflt_value])]);
  return sha(JSON.stringify([objects, columns]));
}

function tableColumns(db, table) {
  return db.prepare(`PRAGMA main.table_xinfo(${quote(table)})`).all();
}

export function parsePopulationPolicy(bytes) {
  let policy;
  try { policy = JSON.parse(bytes); } catch { refuse('population_policy_invalid'); }
  const keys = Object.keys(DEFAULT_POPULATION_POLICY.domains);
  ensure(policy?.protocol === DEFAULT_POPULATION_POLICY.protocol && JSON.stringify(Object.keys(policy)) === '["protocol","domains"]' &&
    JSON.stringify(Object.keys(policy.domains ?? {}).sort()) === JSON.stringify([...keys].sort()) &&
    keys.every(key => Array.isArray(policy.domains[key]) && policy.domains[key].length > 0 && policy.domains[key].length <= 64 &&
      new Set(policy.domains[key]).size === policy.domains[key].length &&
      policy.domains[key].every(value => typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value))), 'population_policy_invalid');
  return policy;
}

// Returns reason codes only; never row values.
export function classifyV0(db, policy = DEFAULT_POPULATION_POLICY) {
  const reasons = [];
  if (v0CatalogueSha256(db) !== V0_CATALOGUE_SHA256) return ['catalog_mismatch'];
  if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok') reasons.push('integrity_failed');
  if (db.prepare('PRAGMA foreign_key_check').get()) reasons.push('foreign_key_failed');
  for (const table of [...INSERTION_ORDER, 'sessions']) {
    for (const column of tableColumns(db, table)) {
      const allowed = column.type === 'INTEGER' ? 'integer' : 'text';
      const nullable = column.notnull === 0 && column.pk === 0;
      const bad = db.prepare(`SELECT 1 FROM ${quote(table)} WHERE typeof(${quote(column.name)}) NOT IN (?, ?) LIMIT 1`)
        .get(allowed, nullable ? 'null' : allowed);
      if (bad) { reasons.push('storage_class_mismatch'); break; }
    }
  }
  if (reasons.length) return [...new Set(reasons)];
  // V0 issues 64-hex tokens and keys and scrypt hashes. A shorter legacy
  // secret is outside the known shape and would escape the substring check.
  for (const [table, column] of LEGACY_SECRET_COLUMNS) {
    if (db.prepare(`SELECT 1 FROM ${quote(table)} WHERE length(${quote(column)}) < ? LIMIT 1`).get(MIN_LEGACY_SECRET)) {
      reasons.push('legacy_secret_too_short');
      break;
    }
  }
  const count = table => db.prepare(`SELECT count(*) n FROM ${quote(table)}`).get().n;
  if (count('tenants') !== 1) reasons.push('tenant_population_pending');
  if (count('users') !== 1) reasons.push('user_population_pending');
  if (count('meta') !== 1 || !db.prepare("SELECT 1 FROM meta WHERE key='signing_key'").get()) reasons.push('meta_policy_pending');
  if (!identityPattern.test(String(db.prepare('SELECT id FROM tenants LIMIT 1').get()?.id ?? ''))) reasons.push('tenant_identity_unsupported');
  // jobs.token is the unsubscribe token (body link and List-Unsubscribe). A
  // job that may have been delivered keeps links in recipients' mailboxes;
  // replacing its token needs Pedro's decision, so only local jobs convert.
  if (db.prepare("SELECT 1 FROM jobs WHERE mode IS NOT 'local' LIMIT 1").get()) reasons.push('delivered_job_token_decision_pending');
  for (const [field, values] of Object.entries(policy.domains)) {
    const [table, column] = field.split('.');
    const marks = values.map(() => '?').join(',');
    if (db.prepare(`SELECT 1 FROM ${quote(table)} WHERE ${quote(column)} NOT IN (${marks}) LIMIT 1`).get(...values)) {
      reasons.push('value_domain_pending');
    }
  }
  // V11: V0 declares no FKs for jobs.campaign/contact or jobs.tenant/email.
  if (db.prepare(`SELECT 1 FROM jobs j LEFT JOIN contacts c ON c.id=j.contact LEFT JOIN entities e ON e.id=j.campaign
    WHERE c.id IS NULL OR e.id IS NULL OR j.tenant IS NOT c.tenant OR j.tenant IS NOT e.tenant OR j.email IS NOT c.email LIMIT 1`).get()) {
    reasons.push('logical_link_mismatch');
  }
  if (db.prepare(`SELECT 1 FROM job_feedback f LEFT JOIN jobs j ON j.id=f.job WHERE j.id IS NULL LIMIT 1`).get()) reasons.push('logical_link_mismatch');
  // V07: consent bit and contact/suppression relation, without inferring consent.
  if (db.prepare('SELECT 1 FROM contacts WHERE consent NOT IN (0,1) LIMIT 1').get()) reasons.push('consent_unmapped');
  if (db.prepare(`SELECT 1 FROM contacts c LEFT JOIN suppressions s ON s.tenant=c.tenant AND s.email=c.email
      WHERE c.status='unsubscribed' AND s.tenant IS NULL LIMIT 1`).get() ||
      db.prepare(`SELECT 1 FROM suppressions s LEFT JOIN contacts c ON c.tenant=s.tenant AND c.email=s.email WHERE c.id IS NULL LIMIT 1`).get()) {
    reasons.push('suppression_relation_unmapped');
  }
  return [...new Set(reasons)];
}

function retainedColumns(db) {
  return INSERTION_ORDER.map(table => [table, tableColumns(db, table).map(column => column.name)
    .filter(column => !Object.hasOwn(REPLACED, `${table}.${column}`))]);
}

// Storage class + bytes + multiplicity per table. Reports only digests.
function typedBags(db, projection) {
  return Object.fromEntries(projection.map(([table, columns]) => {
    if (!columns.length) return [table, { rows: db.prepare(`SELECT count(*) n FROM ${quote(table)}`).get().n, sha256: null }];
    const statement = db.prepare(`SELECT ${columns.flatMap(c => [`typeof(${quote(c)})`, `hex(CAST(${quote(c)} AS BLOB))`]).join(',')} FROM ${quote(table)}`);
    statement.setReturnArrays(true);
    const rows = statement.all().map(row => JSON.stringify(row)).sort();
    return [table, { rows: rows.length, sha256: sha(JSON.stringify(rows)) }];
  }));
}

function legacySecrets(db) {
  const values = new Set();
  for (const [table, column] of LEGACY_SECRET_COLUMNS) {
    for (const row of db.prepare(`SELECT ${quote(column)} v FROM ${quote(table)}`).iterate()) values.add(String(row.v));
  }
  return values;
}

// ---------------------------------------------------------------- phase builders

function copySource(sourcePin, staged) {
  const input = openSync(sourcePin.path, constants.O_RDONLY | noFollow);
  const output = openSync(staged, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow, 0o600);
  try {
    const hash = createHash('sha256'), block = Buffer.alloc(1 << 20);
    let offset = 0;
    for (let count; (count = readSync(input, block, 0, block.length, offset)) > 0; offset += count) {
      hash.update(block.subarray(0, count));
      for (let written = 0; written < count;) written += writeSync(output, block, written, count - written);
    }
    ensure(hash.digest('hex') === sourcePin.sha256 && String(offset) === sourcePin.size, 'source_digest_mismatch');
    fchmodSync(output, 0o400);
    fsyncSync(output);
  } finally { closeSync(output); closeSync(input); }
}

async function pinnedHistory() {
  const plan = describeMainReceiptMigrationPlan({ sourceSchemaVersion: '0018', targetSchemaVersion: '0019' });
  const migrations = await loadMigrations();
  ensure(migrations.length === 18 && migrations.every((m, i) => m.id === String(i + 1).padStart(4, '0')) &&
    sha(JSON.stringify(migrations.map(({ id, checksum }) => [id, checksum]))) === plan.sourceLedgerSha256, 'ledger_unpinned');
  return { plan, migrations };
}

async function buildConverted(ctx, staged) {
  const { credentials, derived, intent } = ctx;
  const source = readOnlyDatabase(join(ctx.work, ARTIFACTS.clone));
  let target;
  try {
    const policy = ctx.policy;
    const reasons = classifyV0(source, policy);
    ensure(!reasons.length, `population_refused:${reasons.join('+')}`);
    const legacy = legacySecrets(source);
    for (const row of source.prepare('SELECT password FROM users').iterate()) {
      ensure(!verifyPasswordCredentialSync(credentials.password, row.password), 'password_reused');
    }
    ensure(!legacy.has(credentials.signingKey), 'signing_key_reused');
    const { migrations } = await pinnedHistory();
    target = new DatabaseSync(staged);
    target.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF');
    const ddl = source.prepare("SELECT type,sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, rowid").all();
    target.exec('BEGIN IMMEDIATE');
    for (const { sql } of ddl) target.exec(sql);
    const replacements = {
      rotatedPasswordHash: () => derived.passwordHash,
      fixedSigningKeyName: () => 'signing_key',
      freshSigningKey: () => credentials.signingKey,
    };
    for (const table of INSERTION_ORDER) {
      const columns = tableColumns(source, table).map(column => column.name);
      const names = columns.map(quote).join(',');
      const read = source.prepare(`SELECT ${names} FROM ${quote(table)} ORDER BY rowid`);
      read.setReadBigInts(true);
      const insert = target.prepare(`INSERT INTO ${quote(table)} (${names}) VALUES (${columns.map(() => '?').join(',')})`);
      for (const row of read.iterate()) {
        const values = columns.map(column => {
          const rule = REPLACED[`${table}.${column}`];
          if (!rule) return row[column];
          if (rule === 'freshSuppressedLocalToken') return derived.jobToken(row.id);
          return replacements[rule]();
        });
        ensure(insert.run(...values).changes === 1, 'conversion_failed');
      }
    }
    if (ctx.crashAt === 'convert-uncommitted') process.exit(42);
    target.exec('COMMIT');
    const applied = applyUp({ db: target, databasePath: staged, migrations, now: new Date(intent.appliedAt),
      backupDirectory: join(ctx.work, 'staging', 'migration-backups'), env: { SEND_ENABLED: 'false', TEST_SEND_ENABLED: 'false' } });
    ensure(applied.changed && applied.applied.length === 18, 'conversion_failed');
    target.close();
    target = undefined;
    requireNoSidecars(staged, 'conversion_failed');
    sealFile(staged);
    const converted = readOnlyDatabase(staged);
    try {
      ensure(converted.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
        !converted.prepare('PRAGMA foreign_key_check').get() &&
        sha(JSON.stringify(mainCheckpointMigrationCatalogue(converted))) === DESTINATION_CATALOGUE_SHA256 &&
        checkpointBusinessCatalogueHashV2(converted) === REVISION_IDENTITY_SCHEMA_PINS.target, 'converted_catalogue_mismatch');
      const objects = converted.prepare(`SELECT type,name,tbl_name,CAST(sql AS BLOB) sql FROM main.sqlite_schema ORDER BY type,name`).all()
        .map(row => ({ type: row.type, name: row.name, table: row.tbl_name, sqlSha256: row.sql === null ? null : sha(row.sql) }));
      ensure(sha(JSON.stringify(objects)) === DESTINATION_RAW_OBJECTS_SHA256, 'converted_catalogue_mismatch');
      const projection = retainedColumns(source);
      const before = typedBags(source, projection), after = typedBags(converted, projection);
      ensure(JSON.stringify(before) === JSON.stringify(after), 'retained_data_mismatch');
      assertCredentialState(converted, ctx, legacy);
      return { retainedBagsSha256: sha(JSON.stringify(after)), rows: Object.fromEntries(Object.entries(after).map(([t, v]) => [t, v.rows])) };
    } finally { converted.close(); }
  } finally { target?.close(); source.close(); }
}

// Credentials after conversion: no legacy session, token, key or hash
// survives anywhere; only the new hash, new key and fresh job tokens remain.
function assertCredentialState(db, ctx, legacy) {
  const { credentials, derived } = ctx;
  ensure(db.prepare('SELECT count(*) n FROM sessions').get().n === 0, 'legacy_session_survives');
  if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='login_operations'").get()) {
    ensure(db.prepare('SELECT count(*) n FROM login_operations').get().n === 0, 'legacy_session_survives');
  }
  for (const token of legacy) {
    ensure(!findSessionUser(db, token, 0), 'legacy_session_survives');
  }
  const users = db.prepare('SELECT password FROM users').all();
  ensure(users.length === 1 && users[0].password === derived.passwordHash &&
    verifyPasswordCredentialSync(credentials.password, users[0].password), 'password_not_rotated');
  const meta = db.prepare("SELECT key, value, typeof(value) t FROM meta").all();
  ensure(meta.length === 1 && meta[0].key === 'signing_key' && meta[0].t === 'text' && meta[0].value === credentials.signingKey, 'signing_key_not_rotated');
  for (const row of db.prepare('SELECT id, token FROM jobs').iterate()) ensure(row.token === derived.jobToken(row.id), 'job_token_not_rotated');
  // Exact match for every legacy value; substring match (html, links, any
  // text) for values long enough not to collide with ordinary text.
  const embedded = [...legacy].filter(secret => secret.length >= MIN_EMBEDDED_SECRET);
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
  for (const table of tables) {
    for (const column of tableColumns(db, table)) {
      for (const row of db.prepare(`SELECT ${quote(column.name)} v FROM ${quote(table)} WHERE typeof(${quote(column.name)})='text'`).iterate()) {
        ensure(!legacy.has(row.v) && !embedded.some(secret => row.v.includes(secret)), 'legacy_token_survives');
      }
    }
  }
}

function checkpointConfig(ctx, db, generation, fence) {
  const { intent, derived } = ctx;
  return {
    db, installationId: intent.installationId, storeId: 'main', policyVersion: POLICY_VERSION,
    generationId: generation === '0018' ? derived.ids.gen18 : derived.ids.gen19,
    epochId: generation === '0018' ? derived.ids.ep18 : derived.ids.ep19,
    integrityKey: generation === '0018' ? derived.keys.k18 : derived.keys.k19,
    assertFence: fence, maxRows: intent.maxRows, maxBytes: intent.maxBytes,
  };
}

function bagDigest(options, installed) {
  const { tables } = inspectMainCheckpointV2Catalogue(options, installed);
  return sha(JSON.stringify(tables.map(table => [table.name, Array.from(scanMainCheckpointV2Table(options.db, table), sha).sort()])));
}

// Physical population step of prepareMainCheckpointV2Migration, without its
// V1 predecessor branch (V0 has no authenticated predecessor).
function populate(options) {
  const key = deriveMainCheckpointV2Key(options.integrityKey, options);
  const scope = mainCheckpointV2Identity(options);
  try {
    for (const table of inspectMainCheckpointV2Catalogue(options).tables) {
      const namespace = macV2(key, 'posta/main-v2/table-context', scope, table.name);
      const tree = openPersistentRowMultisetV2({ ...options, integrityKey: key, tree: table.name, namespace, maxRowBytes: options.maxBytes });
      try {
        let root = initializePersistentRowMultisetV2(tree);
        for (const row of scanMainCheckpointV2Table(options.db, table)) root = applyPersistentRowChangesV2(tree, root, [{ kind: 'insert', row }]);
        auditPersistentRowMultisetV2(tree, root);
      } finally { closePersistentRowMultisetV2(tree); }
    }
    buildScheduleIndexesV2({ sourceDb: options.db, storeDb: options.db, key, scope, assertFence: options.assertFence,
      maxRows: options.maxRows, maxBytes: options.maxBytes });
  } finally { key.fill(0); }
}

function genesisCommitment(key, parts) {
  return createHmac('sha256', key).update(canonical(parts)).digest('hex');
}

function firstGenesis(ctx, root) {
  const { intent, derived } = ctx;
  const parts = ['POSTA_V0_FIRST_GENERATION_GENESIS_V1', intent.installationId, intent.tenantId, 'main', derived.ids.gen18,
    derived.ids.ep18, POLICY_VERSION, ctx.lineageSha256, '0018', '0', '1', root];
  return Object.freeze({ position: '0', version: '1', commitment: genesisCommitment(derived.keys.k18, parts), snapshot: root });
}

function receiptGenesis(ctx, first, evidence) {
  const { intent, derived } = ctx;
  const parts = ['POSTA_V0_RECEIPT_GENERATION_GENESIS_V1', intent.installationId, intent.tenantId, 'main', derived.ids.gen19,
    derived.ids.ep19, POLICY_VERSION, ctx.lineageSha256, first.commitment, evidence.evidenceSha256, '0019', '0', '2', evidence.target.projectedRoot];
  return Object.freeze({ position: '0', version: '2', commitment: genesisCommitment(derived.keys.k19, parts), snapshot: evidence.target.projectedRoot });
}

function fileFence(ctx, path) {
  const pinned = lstatSync(path, { bigint: true });
  return () => {
    const now = lstatSync(path, { bigint: true });
    return ctx.lockHeld() && now.isFile() && now.nlink === 1n && now.dev === pinned.dev && now.ino === pinned.ino;
  };
}

function authenticateHead(ctx, path, generation, genesis) {
  const db = readOnlyDatabase(path);
  const options = checkpointConfig(ctx, db, generation, fileFence(ctx, path));
  const verifier = createMainCheckpointV2JournalHeadVerifier({ ...options, genesis, resourceKind: 'main', orderedSpool: false, maxJournalEntries: 1 });
  let gateway;
  try {
    db.exec('BEGIN');
    const head = authenticateMainCheckpointV2JournalHead(verifier);
    ensure(head.count === 0 && headFields.every(field => head[field] === genesis[field]), 'genesis_unverified');
    gateway = openMainCheckpointV2Gateway({ ...options, expectedRoot: genesis.snapshot });
    return { catalogue: describeMainCheckpointV2Gateway(gateway), bags: bagDigest(options, true) };
  } finally {
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    if (db.isTransaction) db.exec('ROLLBACK');
    closeFreshnessJournalVerifier(verifier);
    db.close();
  }
}

async function buildGenesis(ctx, staged) {
  copyOwned(join(ctx.work, ARTIFACTS.convert), staged);
  const db = new DatabaseSync(staged);
  const fence = fileFence(ctx, staged);
  const options = checkpointConfig(ctx, db, '0018', fence);
  let genesis, bags;
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
    const { migrations } = await pinnedHistory();
    const check = validateMigrationHistory(migrations, readAppliedMigrations(db));
    ensure(check.orderValid && !check.unknownApplied.length && !check.checksumMismatches.length && !check.metadataMismatches.length &&
      readAppliedMigrations(db).length === 18 && checkpointBusinessCatalogueHashV2(db) === REVISION_IDENTITY_SCHEMA_PINS.target &&
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('posta_freshness_head','posta_freshness_log')").get(), 'genesis_precondition');
    bags = bagDigest(options, false);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.head);
    db.exec(FRESHNESS_JOURNAL_SCHEMA.log);
    installPersistentRowMultisetSchemaV2(options);
    installOrderedIndexSchemaV2(options);
    const capture = installMainChangeCaptureV2(options);
    try { populate(options); } finally { capture.close(); }
    const built = rebuildInstalledMainCheckpointV2(options);
    try {
      genesis = firstGenesis(ctx, built.root);
      db.prepare('INSERT INTO posta_freshness_head VALUES (1,?,?,?,?)').run(...headFields.map(field => genesis[field]));
      closeMainCheckpointV2Gateway(openMainCheckpointV2Gateway({ ...options, expectedRoot: built.root }));
      ensure(bags === bagDigest(options, true) && fence(), 'genesis_unverified');
      if (ctx.crashAt === 'genesis-uncommitted') process.exit(42);
      db.exec('COMMIT');
    } finally { closeMainCheckpointV2(built); }
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
    db.close();
  }
  requireNoSidecars(staged, 'genesis_unverified');
  sealFile(staged);
  const verified = authenticateHead(ctx, staged, '0018', genesis);
  ensure(verified.bags === bags, 'genesis_unverified');
  return { genesis, businessBagsSha256: bags };
}

function seedTarget(ctx, scratch, genesis, fence) {
  const config = checkpointConfig(ctx, scratch, '0019', fence);
  const key = deriveMainCheckpointV2Key(config.integrityKey, config), scope = mainCheckpointV2Identity(config);
  try {
    scratch.exec('BEGIN');
    for (const table of inspectMainCheckpointV2Catalogue(config).tables) {
      const namespace = macV2(key, 'posta/main-v2/table-context', scope, table.name);
      const tree = openPersistentRowMultisetV2({ ...config, integrityKey: key, namespace, tree: table.name, maxRowBytes: config.maxBytes });
      try {
        let root = initializePersistentRowMultisetV2(tree);
        for (const row of scanMainCheckpointV2Table(scratch, table)) root = applyPersistentRowChangesV2(tree, root, [{ kind: 'insert', row }]);
        auditPersistentRowMultisetV2(tree, root);
      } finally { closePersistentRowMultisetV2(tree); }
    }
    buildScheduleIndexesV2({ ...config, sourceDb: scratch, storeDb: scratch, key, scope });
    scratch.prepare('INSERT INTO main.posta_freshness_head VALUES(1,?,?,?,?)').run(...headFields.map(field => genesis[field]));
    scratch.exec('COMMIT');
  } finally {
    if (scratch.isTransaction) scratch.exec('ROLLBACK');
    key.fill(0);
  }
}

async function buildProjection(ctx, staged) {
  const first = ctx.records.genesis.genesis;
  const sourcePath = join(ctx.work, ARTIFACTS.genesis);
  const db = readOnlyDatabase(sourcePath);
  const sourceOptions = checkpointConfig(ctx, db, '0018', fileFence(ctx, sourcePath));
  const target = checkpointConfig(ctx, undefined, '0019', () => true);
  delete target.db;
  delete target.assertFence;
  const plan = describeMainReceiptMigrationPlan({ sourceSchemaVersion: '0018', targetSchemaVersion: '0019' });
  let scratch, genesis, evidence;
  try {
    const projection = await openMainReceiptMigrationScratch({
      source: { ...sourceOptions, tenantId: ctx.intent.tenantId, genesis: first, maxJournalEntries: 1 },
      target: { ...target, tenantId: ctx.intent.tenantId }, plan, expectedHead: first,
    });
    scratch = projection.scratch;
    evidence = projection.evidence;
    ensure(evidence.planSha256 === plan.planSha256 && evidence.target.receiptCount === 0 && evidence.candidateOnly === true &&
      evidence.activationPermitted === false && headFields.every(field => evidence.source.head[field] === first[field]), 'projection_unverified');
    genesis = receiptGenesis(ctx, first, evidence);
    seedTarget(ctx, scratch, genesis, () => ctx.lockHeld());
    if (ctx.crashAt === 'project-unwritten') process.exit(42);
    await backup(scratch, staged);
  } finally { scratch?.close(); db.close(); }
  requireNoSidecars(staged, 'projection_unverified');
  sealFile(staged);
  const audited = authenticateHead(ctx, staged, '0019', genesis);
  ensure(audited.catalogue.schemaHash === evidence.target.schemaHash &&
    audited.catalogue.indexCatalogHash === evidence.target.indexCatalogHash, 'projection_unverified');
  const check = readOnlyDatabase(staged);
  try {
    ensure(checkpointBusinessCatalogueHashV2(check) === plan.targetBusinessCatalogue &&
      !check.prepare('SELECT 1 FROM main.campaign_revision_receipts LIMIT 1').get() &&
      !check.prepare('PRAGMA foreign_key_check').get() &&
      check.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'projection_unverified');
  } finally { check.close(); }
  return { genesis, evidence: JSON.parse(JSON.stringify(evidence)) };
}

function copyOwned(from, to) {
  const input = openSync(from, constants.O_RDONLY | noFollow);
  try {
    const bytes = readFileSync(input);
    writeExclusive(to, bytes, 0o600);
  } finally { closeSync(input); }
}

// ---------------------------------------------------------------- engine

// Location-independent identity of the attempt: the same source bytes, attempt,
// credentials and policy give the same lineage in any work directory.
function lineageOf(intent) {
  return sha(canonical(['posta/v0-executor/lineage/v1', intent.attempt, intent.appliedAt, intent.installationId, intent.tenantId,
    intent.policyVersion, intent.source.sha256, intent.source.size, intent.maxRows, intent.maxBytes, intent.populationPolicySha256,
    intent.executorSha256, intent.receiptPlanSha256, intent.ids, intent.ceremonySha256]));
}

function crash(ctx, point) { if (ctx.crashAt === point) process.exit(42); }

function clearStaging(work) {
  const staging = join(work, 'staging');
  if (exists(staging)) {
    const info = lstatSync(staging);
    ensure(info.isDirectory() && !info.isSymbolicLink(), 'work_inventory_unexpected');
    rmSync(staging, { recursive: true });
  }
  mkdirSync(staging, { mode: 0o700 });
  syncDirectory(work);
  return staging;
}

function inventoryCheck(work) {
  for (const name of readdirSync(work)) ensure(WORK_NAMES.has(name) || /^\.[a-z0-9-]+\.json\.tmp$/.test(name), 'work_inventory_unexpected');
}

function verifyArtifact(ctx, name, record) {
  const pin = pinFile(join(ctx.work, ARTIFACTS[name]), 'artifact_changed');
  ensure(pin.mode === '400' && samePin(pin, record.artifact, ['dev', 'ino', 'size', 'sha256']), 'artifact_changed');
  return pin;
}

async function runPhase(ctx, name, build) {
  crash(ctx, `before-${name}`);
  const recorded = readRecord(ctx.work, `${name}.json`);
  if (recorded) {
    ensure(recorded.value.protocol === EXECUTOR_PROTOCOL && recorded.value.phase === name &&
      recorded.value.attempt === ctx.intent.attempt && recorded.value.intentSha256 === ctx.intentSha256, 'record_divergent');
    if (ARTIFACTS[name]) verifyArtifact(ctx, name, recorded.value);
    ctx.records[name] = recorded.value;
    return 'verified';
  }
  const staging = clearStaging(ctx.work);
  let artifact = null, extra = {};
  if (ARTIFACTS[name]) {
    const staged = join(staging, ARTIFACTS[name]);
    extra = await build(staged) ?? {};
    crash(ctx, `staged-${name}`);
    const stagedPin = pinFile(staged, 'artifact_changed');
    const final = join(ctx.work, ARTIFACTS[name]);
    if (exists(final)) {
      // Renamed before a crash: the deterministic rebuild must be identical.
      const finalPin = pinFile(final, 'artifact_divergent');
      ensure(finalPin.sha256 === stagedPin.sha256 && finalPin.mode === '400', 'artifact_divergent');
    } else {
      renameSync(staged, final);
      syncDirectory(ctx.work);
      syncDirectory(staging);
    }
    crash(ctx, `renamed-${name}`);
    const pin = pinFile(final, 'artifact_changed');
    artifact = { dev: pin.dev, ino: pin.ino, size: pin.size, sha256: pin.sha256 };
  } else {
    extra = await build() ?? {};
  }
  const record = { protocol: EXECUTOR_PROTOCOL, phase: name, attempt: ctx.intent.attempt, intentSha256: ctx.intentSha256,
    ...(artifact ? { artifact } : {}), ...extra };
  writeRecordAtomic(ctx.work, `${name}.json`, record, staging);
  crash(ctx, `recorded-${name}`);
  clearStaging(ctx.work);
  ctx.records[name] = record;
  return 'built';
}

function openLock(work) {
  const path = join(work, 'executor.lock');
  const lock = new DatabaseSync(path, { timeout: 0 });
  try {
    lock.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE');
    lock.exec('CREATE TABLE IF NOT EXISTS guard(id INTEGER PRIMARY KEY)');
    lock.exec('BEGIN EXCLUSIVE');
  } catch {
    lock.close();
    refuse('work_locked');
  }
  const pinned = lstatSync(path, { bigint: true });
  return {
    held() {
      const now = lstatSync(path, { bigint: true });
      return lock.isTransaction && now.dev === pinned.dev && now.ino === pinned.ino;
    },
    close() { if (lock.isTransaction) lock.exec('ROLLBACK'); lock.close(); },
  };
}

function prepareWork(work, rollbackDir) {
  ensure(isAbsolute(work) && isAbsolute(rollbackDir) && !inside(work, rollbackDir) && !inside(rollbackDir, work), 'work_invalid');
  privateDirectory(rollbackDir, 'rollback_dir_invalid');
  if (!exists(work)) {
    ensure(exists(dirname(work)), 'work_invalid');
    mkdirSync(work, { mode: 0o700 });
    syncDirectory(dirname(work));
  }
  privateDirectory(work, 'work_invalid');
}

function rolledBackMarker(rollbackDir, attempt) { return join(rollbackDir, `${attempt}.rolled-back.json`); }

function normalizeRunOptions(options) {
  const out = { ...options };
  ensure(typeof out.source === 'string' && isAbsolute(out.source), 'source_invalid');
  ensure(typeof out.sourceSha256 === 'string' && hex64.test(out.sourceSha256), 'source_digest_required');
  ensure(typeof out.installationId === 'string' && identityPattern.test(out.installationId), 'installation_invalid');
  out.attempt ??= null;
  ensure(out.attempt === null || uuidV4.test(out.attempt), 'attempt_invalid');
  out.appliedAt ??= null;
  ensure(out.appliedAt === null || (typeof out.appliedAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/.test(out.appliedAt) &&
    new Date(out.appliedAt).toISOString() === out.appliedAt), 'applied_at_invalid');
  out.maxRows ??= 1_000_000;
  out.maxBytes ??= 1024 * 1024 * 1024;
  ensure([out.maxRows, out.maxBytes].every(n => Number.isSafeInteger(n) && n > 0), 'limits_invalid');
  return out;
}

// Library entry point. `credentials` must come from readCredentialsFromFd or
// readCredentialsInteractive; `crashAt` exists only for the crash tests.
export async function runExecutor(input) {
  const options = normalizeRunOptions(input);
  const { credentials } = options;
  ensure(credentials && typeof credentials.password === 'string', 'credentials_required');
  assertNotExposed(credentials, options.argv ?? process.argv, options.env ?? process.env);
  process.umask(0o077);
  prepareWork(options.work, options.rollbackDir);
  ensure(!inside(options.work, options.source) && !inside(options.rollbackDir, options.source), 'source_invalid');
  const lock = openLock(options.work);
  const ctx = { work: options.work, rollbackDir: options.rollbackDir, credentials, crashAt: options.crashAt ?? null,
    lockHeld: () => lock.held(), records: {} };
  let derived;
  try {
    inventoryCheck(options.work);
    // The source is opened only with O_RDONLY. Its digest is the operator's
    // reference from the verified restoration; mismatch refuses everything.
    const sourcePin = pinFile(options.source, 'source_unavailable');
    ensure(sourcePin.sha256 === options.sourceSha256, 'source_digest_mismatch');
    let policyBytes = canonical(DEFAULT_POPULATION_POLICY);
    if (options.populationPolicy) {
      const pin = pinFile(options.populationPolicy, 'population_policy_invalid');
      ensure(pin.sha256 === options.populationPolicySha256, 'population_policy_digest_mismatch');
      policyBytes = readFileSync(options.populationPolicy);
      ensure(sha(policyBytes) === pin.sha256, 'population_policy_digest_mismatch');
    }
    ctx.policy = parsePopulationPolicy(policyBytes);
    const executorSha256 = sha(readFileSync(new URL(import.meta.url)));
    let intentRecord = readRecord(options.work, 'intent.json');
    if (!intentRecord) {
      ensure(readdirSync(options.work).every(name => ['executor.lock', 'executor.lock-journal', 'staging'].includes(name)), 'work_inventory_unexpected');
      const attempt = options.attempt ?? randomUUID();
      ensure(!exists(rolledBackMarker(options.rollbackDir, attempt)), 'attempt_rolled_back');
      derived = derive(credentials, attempt);
      const probe = readOnlyDatabase(options.source);
      let tenantId = '';
      try {
        ensure(v0CatalogueSha256(probe) === V0_CATALOGUE_SHA256, 'population_refused:catalog_mismatch');
        tenantId = String(probe.prepare('SELECT id FROM tenants ORDER BY rowid LIMIT 1').get()?.id ?? '');
      } finally { probe.close(); }
      ensure(identityPattern.test(tenantId), 'population_refused:tenant_identity_unsupported');
      const intent = {
        protocol: EXECUTOR_PROTOCOL, phase: 'intent', attempt,
        appliedAt: options.appliedAt ?? new Date(Math.floor(Date.now() / 1000) * 1000).toISOString(),
        installationId: options.installationId, tenantId, policyVersion: POLICY_VERSION,
        source: { path: sourcePin.path, dev: sourcePin.dev, ino: sourcePin.ino, size: sourcePin.size, mtimeNs: sourcePin.mtimeNs, sha256: sourcePin.sha256 },
        rollbackDir: options.rollbackDir, maxRows: options.maxRows, maxBytes: options.maxBytes,
        populationPolicySha256: sha(policyBytes), executorSha256,
        receiptPlanSha256: describeMainReceiptMigrationPlan({ sourceSchemaVersion: '0018', targetSchemaVersion: '0019' }).planSha256,
        ids: derived.ids, ceremonySha256: derived.ceremony,
      };
      intent.lineageSha256 = lineageOf(intent);
      crash(ctx, 'before-intent');
      clearStaging(options.work);
      writeRecordAtomic(options.work, 'intent.json', intent, join(options.work, 'staging'));
      crash(ctx, 'recorded-intent');
      intentRecord = readRecord(options.work, 'intent.json');
    }
    const intent = intentRecord.value;
    ensure(intent.protocol === EXECUTOR_PROTOCOL && intent.phase === 'intent', 'record_divergent');
    ensure(!exists(rolledBackMarker(options.rollbackDir, intent.attempt)), 'attempt_rolled_back');
    ensure((options.attempt ?? intent.attempt) === intent.attempt && (options.appliedAt ?? intent.appliedAt) === intent.appliedAt &&
      intent.installationId === options.installationId && intent.rollbackDir === options.rollbackDir &&
      intent.maxRows === options.maxRows && intent.maxBytes === options.maxBytes, 'intent_mismatch');
    ensure(samePin(intent.source, sourcePin), 'source_changed');
    ensure(intent.populationPolicySha256 === sha(policyBytes), 'population_policy_digest_mismatch');
    ensure(intent.executorSha256 === executorSha256, 'executor_changed');
    derived ??= derive(credentials, intent.attempt);
    ensure(derived.ceremony === intent.ceremonySha256 && JSON.stringify(derived.ids) === JSON.stringify(intent.ids), 'credential_mismatch');
    ensure(intent.lineageSha256 === lineageOf(intent), 'record_divergent');
    Object.assign(ctx, { intent, intentSha256: intentRecord.sha256, lineageSha256: intent.lineageSha256, derived });

    const outcomes = {};
    outcomes.clone = await runPhase(ctx, 'clone', staged => { copySource(sourcePin, staged); return { source: intent.source }; });
    outcomes.reference = await runPhase(ctx, 'reference', () => {
      const reference = {
        protocol: ROLLBACK_PROTOCOL, attempt: intent.attempt, intentSha256: ctx.intentSha256, state: 'PRE_MIGRATION',
        source: intent.source, clone: { sha256: ctx.records.clone.artifact.sha256, size: ctx.records.clone.artifact.size },
        work: options.work, recordedAt: intent.appliedAt,
        rule: 'Restore the source bytes verified by SHA-256 only while the 0019 candidate and any active copy carry no new effect.',
      };
      const bytes = writeRecordAtomic(options.rollbackDir, `${intent.attempt}.pre-migration.json`, reference);
      return { rollbackReference: { path: join(options.rollbackDir, `${intent.attempt}.pre-migration.json`), sha256: sha(bytes) } };
    });
    outcomes.convert = await runPhase(ctx, 'convert', staged => buildConverted(ctx, staged));
    outcomes.genesis = await runPhase(ctx, 'genesis', staged => buildGenesis(ctx, staged));
    outcomes.project = await runPhase(ctx, 'project', staged => buildProjection(ctx, staged));
    outcomes.complete = await runPhase(ctx, 'complete', () => {
      const legacyDb = readOnlyDatabase(join(ctx.work, ARTIFACTS.clone));
      let legacy;
      try { legacy = legacySecrets(legacyDb); } finally { legacyDb.close(); }
      const final = readOnlyDatabase(join(ctx.work, ARTIFACTS.project));
      try { assertCredentialState(final, ctx, legacy); } finally { final.close(); }
      const candidate = { sha256: ctx.records.project.artifact.sha256, size: ctx.records.project.artifact.size,
        path: join(ctx.work, ARTIFACTS.project) };
      const bytes = writeRecordAtomic(options.rollbackDir, `${intent.attempt}.candidate.json`, {
        protocol: ROLLBACK_PROTOCOL, attempt: intent.attempt, intentSha256: ctx.intentSha256, state: 'CANDIDATE_SEALED',
        preMigrationSha256: ctx.records.reference.rollbackReference.sha256, candidate,
      });
      return { candidate, candidateReferenceSha256: sha(bytes), legacySecretsChecked: legacy.size, ...FLAGS };
    });
    // Every run, including a repeated one, re-verifies the untouched source.
    ensure(samePin(pinFile(options.source, 'source_changed'), intent.source), 'source_changed');
    for (const name of Object.keys(ARTIFACTS)) verifyArtifact(ctx, name, ctx.records[name]);
    return Object.freeze({
      result: Object.values(outcomes).every(outcome => outcome === 'verified') ? 'verified' : 'completed',
      attempt: intent.attempt, phases: outcomes,
      digests: Object.fromEntries(Object.keys(ARTIFACTS).map(name => [name, ctx.records[name].artifact.sha256])),
      genesis0018: ctx.records.genesis.genesis, genesis0019: ctx.records.project.genesis,
      rollbackReference: ctx.records.reference.rollbackReference.path, ...FLAGS,
    });
  } finally {
    derived?.close();
    lock.close();
  }
}

// Restore the pre-migration image only while no new effect exists. The V0
// source is never reopened for writing: bytes go to a new path chosen by the
// operator, verified by the SHA-256 in the rollback reference.
// Record the path of the copy that E7 installs, so a later rollback must
// compare it with the sealed candidate and cannot silently ignore it.
export async function registerActiveCopy({ work, rollbackDir, active }) {
  process.umask(0o077);
  ensure(isAbsolute(work) && isAbsolute(rollbackDir) && typeof active === 'string' && isAbsolute(active), 'register_invalid');
  privateDirectory(work, 'work_invalid');
  privateDirectory(rollbackDir, 'rollback_dir_invalid');
  const lock = openLock(work);
  try {
    const intentRecord = readRecord(work, 'intent.json');
    const complete = readRecord(work, 'complete.json');
    ensure(intentRecord && complete, 'candidate_incomplete');
    ensure(!exists(rolledBackMarker(rollbackDir, intentRecord.value.attempt)), 'attempt_rolled_back');
    const pin = pinFile(active, 'active_divergent');
    ensure(pin.sha256 === complete.value.candidate.sha256, 'active_divergent');
    const name = `${intentRecord.value.attempt}.active.json`;
    const prior = readRecord(rollbackDir, name);
    ensure(!prior || prior.value.active.path === active, 'active_already_registered');
    if (!prior) writeRecordAtomic(rollbackDir, name, { protocol: ROLLBACK_PROTOCOL, attempt: intentRecord.value.attempt, state: 'ACTIVE_REGISTERED',
      active: { path: active, dev: pin.dev, ino: pin.ino }, candidateSha256: complete.value.candidate.sha256 });
    return Object.freeze({ result: 'active_registered', attempt: intentRecord.value.attempt, active, ...FLAGS });
  } finally { lock.close(); }
}

// `active` is mandatory: the installed copy's path, or 'none' when nothing was
// installed (refused once an active copy is registered). The clone replaces a
// changed source only with allowCloneFallback === 'yes'.
export async function rollbackExecutor({ work, rollbackDir, restoreTo, active, allowCloneFallback }) {
  process.umask(0o077);
  ensure(typeof active === 'string' && (active === 'none' || isAbsolute(active)), 'rollback_active_required');
  ensure(allowCloneFallback === undefined || allowCloneFallback === 'yes', 'rollback_invalid');
  ensure(isAbsolute(work) && isAbsolute(rollbackDir) && isAbsolute(restoreTo), 'rollback_invalid');
  privateDirectory(work, 'work_invalid');
  privateDirectory(rollbackDir, 'rollback_dir_invalid');
  ensure(!inside(work, restoreTo) && !inside(rollbackDir, restoreTo), 'rollback_invalid');
  const lock = openLock(work);
  try {
    const intentRecord = readRecord(work, 'intent.json');
    ensure(intentRecord, 'rollback_reference_missing');
    const intent = intentRecord.value;
    const reference = readRecord(rollbackDir, `${intent.attempt}.pre-migration.json`);
    const referenceRecord = readRecord(work, 'reference.json');
    ensure(reference && referenceRecord && referenceRecord.value.rollbackReference.sha256 === reference.sha256 &&
      reference.value.intentSha256 === intentRecord.sha256 && reference.value.source.sha256 === intent.source.sha256, 'rollback_reference_missing');
    const markerPath = rolledBackMarker(rollbackDir, intent.attempt);
    const marker = readRecord(rollbackDir, basename(markerPath));
    if (marker) {
      const restored = pinFile(restoreTo, 'rollback_divergent');
      ensure(marker.value.restored.path === restoreTo && marker.value.restored.sha256 === restored.sha256 &&
        restored.sha256 === reference.value.source.sha256, 'rollback_divergent');
      return Object.freeze({ result: 'rolled_back', attempt: intent.attempt, restoredSha256: restored.sha256, from: marker.value.from, repeated: true,
        state: 'PRE_MIGRATION', activationPermitted: false, selection: false, ack: false, send: false });
    }
    // New effects: any change to the sealed candidate, a sidecar or an active
    // copy that differs from the candidate requires reconciliation instead.
    const project = readRecord(work, 'project.json');
    const candidatePath = join(work, ARTIFACTS.project);
    if (project) {
      const pin = pinFile(candidatePath, 'new_effects_reconciliation_required');
      ensure(pin.sha256 === project.value.artifact.sha256 && pin.mode === '400', 'new_effects_reconciliation_required');
    } else {
      ensure(!exists(candidatePath) || pinFile(candidatePath, 'new_effects_reconciliation_required').mode === '400', 'new_effects_reconciliation_required');
    }
    const registered = readRecord(rollbackDir, `${intent.attempt}.active.json`);
    ensure(!registered || registered.value.active.path === active, 'rollback_active_mismatch');
    if (active !== 'none') {
      const pin = pinFile(active, 'new_effects_reconciliation_required');
      ensure(project && pin.sha256 === project.value.artifact.sha256, 'new_effects_reconciliation_required');
    }
    // The original copy, by digest. The private clone only on explicit request.
    const matches = path => {
      try { return pinFile(path, 'rollback_source_unavailable').sha256 === reference.value.source.sha256; }
      catch (error) { if (error instanceof Refusal) return false; throw error; }
    };
    let from = 'source', fromPath = intent.source.path;
    if (!matches(fromPath)) {
      ensure(allowCloneFallback === 'yes', 'source_changed_since_cut');
      from = 'clone';
      fromPath = join(work, ARTIFACTS.clone);
      ensure(matches(fromPath), 'rollback_source_unavailable');
    }
    ensure(exists(dirname(restoreTo)), 'rollback_invalid');
    const temporary = join(dirname(restoreTo), `.${basename(restoreTo)}.posta-rollback.tmp`);
    if (exists(temporary)) unlinkSync(temporary);
    ensure(!exists(restoreTo), 'rollback_target_exists');
    copyOwned(fromPath, temporary);
    ensure(pinFile(temporary, 'rollback_divergent').sha256 === reference.value.source.sha256, 'rollback_divergent');
    ensure(!exists(restoreTo), 'rollback_target_exists');
    renameSync(temporary, restoreTo);
    syncDirectory(dirname(restoreTo));
    const restored = pinFile(restoreTo, 'rollback_divergent');
    ensure(restored.sha256 === reference.value.source.sha256, 'rollback_divergent');
    writeRecordAtomic(rollbackDir, basename(markerPath), {
      protocol: ROLLBACK_PROTOCOL, attempt: intent.attempt, state: 'ROLLED_BACK', preMigrationSha256: reference.sha256,
      restored: { path: restoreTo, sha256: restored.sha256, size: restored.size }, from, active, candidateRetired: true,
    });
    return Object.freeze({ result: 'rolled_back', attempt: intent.attempt, restoredSha256: restored.sha256, from, repeated: false,
      state: 'PRE_MIGRATION', activationPermitted: false, selection: false, ack: false, send: false });
  } finally { lock.close(); }
}

// ---------------------------------------------------------------- CLI

const RUN_FLAGS = { source: 'source', 'source-sha256': 'sourceSha256', work: 'work', 'rollback-dir': 'rollbackDir',
  'installation-id': 'installationId', attempt: 'attempt', 'applied-at': 'appliedAt', 'credentials-fd': 'credentialsFd',
  'population-policy': 'populationPolicy', 'population-policy-sha256': 'populationPolicySha256',
  'max-rows': 'maxRows', 'max-bytes': 'maxBytes' };
const ROLLBACK_FLAGS = { work: 'work', 'rollback-dir': 'rollbackDir', 'restore-to': 'restoreTo', active: 'active',
  'allow-clone-fallback': 'allowCloneFallback' };
const REGISTER_FLAGS = { work: 'work', 'rollback-dir': 'rollbackDir', active: 'active' };

export const USAGE = `Uso (Story 1.1.2, laboratório):
  run --source ABS --source-sha256 HEX --work ABS --rollback-dir ABS --installation-id ID
      [--credentials-fd N] [--attempt UUID] [--applied-at ISO] [--population-policy ABS --population-policy-sha256 HEX]
      Sem --credentials-fd, a cerimônia usa o terminal (cada valor digitado duas vezes, sem eco).
  register-active --work ABS --rollback-dir ABS --active ABS
      A instalação (E7) deve registrar a cópia ativa ANTES de instalá-la.
  rollback --work ABS --rollback-dir ABS --restore-to ABS --active ABS|none [--allow-clone-fallback yes]
      --active none é apenas uma declaração do operador de que nada foi instalado; sem register-active
      ela não é verificada. Com uma cópia registrada, none é recusado.
Credenciais nunca em argumentos ou ambiente. Use ulimit -c 0.
`;

export function parseArguments(argv) {
  const [command, ...rest] = argv;
  if ((command === 'help' || command === '--help') && rest.length === 0) return { command: 'help' };
  const flags = { run: RUN_FLAGS, rollback: ROLLBACK_FLAGS, 'register-active': REGISTER_FLAGS }[command] ?? null;
  ensure(flags && rest.length % 2 === 0, 'usage');
  const out = { command };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i].startsWith('--') ? flags[rest[i].slice(2)] : undefined;
    ensure(key && !Object.hasOwn(out, key) && typeof rest[i + 1] === 'string', 'usage');
    out[key] = rest[i + 1];
  }
  for (const key of ['credentialsFd', 'maxRows', 'maxBytes']) {
    if (out[key] !== undefined) { ensure(/^[1-9][0-9]{0,15}$/.test(out[key]), 'usage'); out[key] = Number(out[key]); }
  }
  return out;
}

async function main() {
  let output;
  try {
    const args = parseArguments(process.argv.slice(2));
    if (args.command === 'help') {
      process.stdout.write(USAGE);
      return;
    }
    if (args.command === 'rollback') {
      output = await rollbackExecutor(args);
    } else if (args.command === 'register-active') {
      output = await registerActiveCopy(args);
    } else {
      const credentials = args.credentialsFd !== undefined ? readCredentialsFromFd(args.credentialsFd) : await readCredentialsInteractive();
      output = await runExecutor({ ...args, credentials });
    }
    process.stdout.write(`${JSON.stringify(output)}\n`);
  } catch (error) {
    // Only fixed codes leave the process: no paths, rows or secrets.
    const reason = error instanceof Refusal ? error.code : 'internal_failure';
    process.stdout.write(`${JSON.stringify({ result: 'refused', reason, ...FLAGS })}\n`);
    process.exitCode = 2;
  }
}

if (import.meta.url === pathToFileURL(realpathSync(process.argv[1] ?? '/')).href) await main();
