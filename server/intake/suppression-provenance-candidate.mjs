// Experimental additive schema and bounded operation. This is not wired to
// production writers and cannot prove coverage or authorize reactivation.
// Callers must supply authenticated event identity and own the transaction.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

const UNKNOWN_SOURCE = createHash('sha256').update('posta/suppression/unknown-existing/v1').digest('hex');

export const SUPPRESSION_PROVENANCE_CANDIDATE_SQL = `
CREATE TABLE intake_suppression_causes_candidate(
  tenant TEXT NOT NULL,
  email TEXT NOT NULL COLLATE NOCASE,
  source_ref TEXT NOT NULL,
  cause TEXT NOT NULL CHECK(cause IN ('unsubscribe','complaint','hard_bounce','manual','unknown_legacy')),
  observed_at TEXT NOT NULL,
  PRIMARY KEY(tenant,email,source_ref)
);
CREATE TRIGGER intake_suppression_causes_candidate_no_replace BEFORE INSERT ON intake_suppression_causes_candidate
WHEN EXISTS(SELECT 1 FROM intake_suppression_causes_candidate WHERE tenant=NEW.tenant AND email=NEW.email COLLATE NOCASE AND source_ref=NEW.source_ref)
BEGIN SELECT RAISE(ABORT,'Causa imutável'); END;
CREATE TRIGGER intake_suppression_causes_candidate_no_update BEFORE UPDATE ON intake_suppression_causes_candidate
BEGIN SELECT RAISE(ABORT,'Causa imutável'); END;
CREATE TRIGGER intake_suppression_causes_candidate_no_delete BEFORE DELETE ON intake_suppression_causes_candidate
BEGIN SELECT RAISE(ABORT,'Causa imutável'); END;
`;

export function assertCandidateSuppressionSchema(db) {
  if (process.env.NODE_ENV === 'production' || !db || db.isTransaction !== false) throw new Error('suppression provenance unavailable');
  const catalog = connection => connection.prepare(`SELECT typeof(type) AS tt,CAST(type AS BLOB) AS tb,typeof(name) AS nt,CAST(name AS BLOB) AS nb,
    typeof(tbl_name) AS bt,CAST(tbl_name AS BLOB) AS bb,typeof(sql) AS st,CAST(sql AS BLOB) AS sb
    FROM main.sqlite_schema WHERE tbl_name='intake_suppression_causes_candidate' ORDER BY CAST(type AS BLOB),CAST(name AS BLOB) LIMIT 17`).all().map(row => {
    if ([['tt','tb'],['nt','nb'],['bt','bb']].some(([type, bytes]) => row[type] !== 'text' || !(row[bytes] instanceof Uint8Array)) || !['text', 'null'].includes(row.st) || (row.st === 'text' && !(row.sb instanceof Uint8Array))) throw new Error('suppression provenance unavailable');
    return [row.tb, row.nb, row.bb, row.sb].map(bytes => bytes === null ? null : Buffer.from(bytes).toString('base64'));
  });
  const reference = new DatabaseSync(':memory:');
  try {
    reference.exec(SUPPRESSION_PROVENANCE_CANDIDATE_SQL);
    if (JSON.stringify(catalog(db)) !== JSON.stringify(catalog(reference))) throw new Error('suppression provenance unavailable');
    return true;
  } finally { reference.close(); }
}

export function recordCandidateSuppressionCause(db, { tenant, email, sourceRef, cause, observedAt, suppressionCreated }) {
  if (process.env.NODE_ENV === 'production' || !db || db.isTransaction !== true ||
      typeof tenant !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(tenant) ||
      typeof email !== 'string' || !/^[\x21-\x7e]{3,254}$/.test(email) ||
      typeof sourceRef !== 'string' || !/^[a-f0-9]{64}$/.test(sourceRef) || sourceRef === UNKNOWN_SOURCE || typeof suppressionCreated !== 'boolean' ||
      !['unsubscribe', 'complaint', 'hard_bounce', 'manual'].includes(cause) ||
      typeof observedAt !== 'string' || !Number.isFinite(Date.parse(observedAt)) || new Date(observedAt).toISOString() !== observedAt) throw new Error('suppression provenance unavailable');
  const existingSuppressions = db.prepare('SELECT email FROM suppressions WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 2').all(tenant, email);
  // Existing case-colliding rows cannot be silently collapsed.
  if (existingSuppressions.length !== 1) throw new Error('suppression provenance unavailable');
  const anyCause = db.prepare('SELECT 1 FROM intake_suppression_causes_candidate WHERE tenant=? AND email=? COLLATE NOCASE LIMIT 1').get(tenant, email);
  if (suppressionCreated && anyCause) throw new Error('suppression provenance conflict');
  if (!suppressionCreated && !anyCause) db.prepare('INSERT INTO intake_suppression_causes_candidate VALUES(?,?,?,?,?)').run(tenant, email, UNKNOWN_SOURCE, 'unknown_legacy', observedAt);
  const existing = db.prepare('SELECT cause,observed_at FROM intake_suppression_causes_candidate WHERE tenant=? AND email=? COLLATE NOCASE AND source_ref=?').get(tenant, email, sourceRef);
  if (existing) {
    if (existing.cause !== cause || existing.observed_at !== observedAt) throw new Error('suppression provenance conflict');
    return Object.freeze({ recorded: false, duplicate: true, reactivationPermitted: false });
  }
  db.prepare('INSERT INTO intake_suppression_causes_candidate VALUES(?,?,?,?,?)').run(tenant, email, sourceRef, cause, observedAt);
  return Object.freeze({ recorded: true, duplicate: false, reactivationPermitted: false });
}
