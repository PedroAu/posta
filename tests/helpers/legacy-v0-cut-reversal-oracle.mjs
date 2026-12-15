// Read-only Story 1.1.2 exercise. The caller holds the simulated cut and
// latest observations outside the images that it can roll back.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openSyntheticConversionPlan } from './legacy-v0-conversion-seal.mjs';
import { typedSyntheticBags } from './legacy-v0-synthetic-harness.mjs';

const families = ['contacts', 'job_feedback', 'jobs', 'provider_events', 'suppressions'];
const files = { archive: 'archive.sqlite', baseline: 'candidate.sqlite', active: 'active.sqlite' };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const requireEvidence = matched => { if (!matched) throw new Error('synthetic_cut_evidence_unavailable'); };

function verifyImage(file, pin) {
  const info = lstatSync(file, { bigint: true });
  requireEvidence(info.isFile() && info.nlink === 1n && (info.mode & 0o777n) === 0o400n &&
    String(info.dev) === pin.device && String(info.ino) === pin.inode &&
    !['-wal', '-shm', '-journal'].some(suffix => readdirSync('.').includes(file + suffix)) &&
    digest(readFileSync(file)) === pin.digest);
}

function readImage(file, pin, inspect) {
  verifyImage(file, pin);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=ON; BEGIN');
    requireEvidence(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok' &&
      !db.prepare('PRAGMA foreign_key_check').get());
    return inspect(db);
  } finally {
    db.close();
    verifyImage(file, pin);
  }
}

function report(result, archiveVerified = false, changedFamilies = []) {
  return { result, archiveVerified, changedFamilies, state: 'UNKNOWN', migrationSourceEligible: false,
    legacyWritable: false, activationPermitted: false, selection: false, ack: false, send: false };
}

async function inspect({ cut, latest }) {
  const intent = readFileSync('intent.json');
  const prepared = readFileSync('prepared.json');
  const preparation = JSON.parse(prepared);
  const confirmation = JSON.parse(readFileSync('verified.json'));
  const contract = await openSyntheticConversionPlan();
  const capture = JSON.parse(intent);
  requireEvidence(cut.attempt === capture.attempt && digest(intent) === cut.intent &&
    capture.plan === contract.sha256 && cut.archive.digest === capture.source.digest &&
    preparation.intent === cut.intent && confirmation.prepared === digest(prepared) &&
    confirmation.result === 'synthetic_only' &&
    ['device', 'inode', 'digest'].every(field => cut.baseline[field] === preparation.target[field]));
  requireEvidence(capture.source.device !== cut.archive.device || capture.source.inode !== cut.archive.inode);
  requireEvidence(readImage(files.archive, cut.archive, contract.checkSource));

  try {
    requireEvidence(latest.attempt === cut.attempt && latest.intent === cut.intent &&
      ['quiet', 'unresolved'].includes(latest.externalEffects));
    requireEvidence(latest.active.device !== cut.baseline.device || latest.active.inode !== cut.baseline.inode);
    const projection = families.flatMap(source_table => contract.plan.source.tables[source_table].columns
      .map(source_column => ({ source_table, source_column })));
    const collect = db => typedSyntheticBags(db, projection);
    const before = readImage(files.baseline, cut.baseline, collect);
    const current = readImage(files.active, latest.active, collect);
    const changes = families.filter(family => before[family].sha256 !== current[family].sha256);
    if (latest.active.digest !== cut.baseline.digest || latest.externalEffects === 'unresolved') {
      return report('reconciliation_required', true, changes);
    }
    return report('archive_verified', true);
  } catch {
    return report('unknown', true);
  }
}

try {
  const root = process.cwd();
  requireEvidence(dirname(root) === realpathSync(tmpdir()) && /^posta-v0-materialize-[a-z0-9]{6}$/i.test(basename(root)) &&
    (lstatSync(root).mode & 0o777) === 0o700 && process.argv.length === 2);
  process.stdout.write(JSON.stringify(await inspect(JSON.parse(readFileSync(0, 'utf8')))));
} catch {
  process.stdout.write(JSON.stringify(report('unknown')));
}
