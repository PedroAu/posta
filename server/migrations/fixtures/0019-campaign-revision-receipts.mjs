// Explicit offline fixture migration. The application migration runner does
// not select this directory or promote a MAIN generation.
import {createHash} from 'node:crypto';
import {FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from '../../intake/operational-campaign-revision-fixture.mjs';
import {REVISION_IDENTITY_SCHEMA_PINS} from '../../campaign-revision-identity-schema-compiled.mjs';
import {mainCheckpointMigrationCatalogue} from '../../intake/main-checkpoint-migration-catalogue.mjs';

const table = 'campaign_revision_receipts';
const digest = column => `length(${column})=64 AND length(CAST(${column} AS BLOB))=64 AND ${column} NOT GLOB '*[^0-9a-f]*'`;
const identifier = column => `length(CAST(${column} AS BLOB)) BETWEEN 1 AND 128 AND instr(${column},char(0))=0 AND ${column} NOT GLOB '*[^A-Za-z0-9._:-]*'`;
const uuid = column => `length(CAST(${column} AS BLOB))=36 AND ${column} NOT GLOB '*[^0-9a-f-]*'
  AND substr(${column},9,1)='-' AND substr(${column},14,1)='-' AND substr(${column},15,1)='4'
  AND substr(${column},19,1)='-' AND substr(${column},20,1) IN ('8','9','a','b') AND substr(${column},24,1)='-'
  AND length(replace(${column},'-',''))=32`;

export const CAMPAIGN_REVISION_RECEIPT_SQL = `
CREATE TABLE ${table}(
  tenant TEXT NOT NULL CHECK(${identifier('tenant')}),
  actor TEXT NOT NULL CHECK(${identifier('actor')}),
  campaign TEXT NOT NULL CHECK(${identifier('campaign')}),
  operation_id TEXT NOT NULL CHECK(${uuid('operation_id')}),
  authority_id TEXT NOT NULL UNIQUE CHECK(${digest('authority_id')}),
  contract_version INTEGER NOT NULL CHECK(contract_version=1),
  action TEXT NOT NULL CHECK(action IN ('review','approve')),
  request_digest TEXT NOT NULL CHECK(${digest('request_digest')}),
  finished_at TEXT NOT NULL CHECK(strftime('%Y-%m-%dT%H:%M:%fZ',finished_at) IS finished_at),
  status INTEGER NOT NULL,
  revision_id TEXT REFERENCES campaign_revision_identity(id),
  approval_id TEXT REFERENCES campaign_approvals(id),
  idempotent INTEGER,
  reject_code TEXT,
  PRIMARY KEY(tenant,actor,campaign,operation_id),
  CHECK(CASE
    WHEN status=201 AND action='review' THEN revision_id IS NOT NULL AND approval_id IS NULL AND idempotent IS NULL AND reject_code IS NULL
    WHEN status=200 AND action='approve' THEN revision_id IS NOT NULL AND approval_id IS NOT NULL AND idempotent IS NOT NULL AND idempotent IN (0,1) AND reject_code IS NULL
    WHEN status IN (404,409) THEN revision_id IS NULL AND approval_id IS NULL AND idempotent IS NULL AND reject_code IS NOT NULL AND (
      (status=404 AND ((action='review' AND reject_code='campaign_not_found') OR (action='approve' AND reject_code IN ('campaign_not_found','revision_not_found'))))
      OR (status=409 AND ((action='review' AND reject_code IN ('campaign_ineligible','review_window_expired'))
          OR (action='approve' AND reject_code IN ('campaign_ineligible','approval_window_expired','revision_obsolete','approval_invalidated')))))
    ELSE 0 END)
) STRICT, WITHOUT ROWID;
CREATE TRIGGER campaign_revision_receipt_insert_guard BEFORE INSERT ON ${table}
WHEN EXISTS(SELECT 1 FROM ${table} WHERE authority_id=NEW.authority_id
  OR (tenant=NEW.tenant AND actor=NEW.actor AND campaign=NEW.campaign AND operation_id=NEW.operation_id))
 OR (NEW.revision_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM campaign_revision_identity i JOIN campaign_revisions r
      ON r.id=i.id AND r.tenant=i.tenant AND r.campaign=i.campaign
    WHERE i.id=NEW.revision_id AND i.tenant=NEW.tenant AND i.campaign=NEW.campaign
      AND (NEW.action='approve' OR (r.created_by=NEW.actor AND r.created_at=NEW.finished_at))))
 OR (NEW.approval_id IS NOT NULL AND NOT EXISTS(
    SELECT 1 FROM campaign_approvals a
    WHERE a.id=NEW.approval_id AND a.revision=NEW.revision_id AND a.tenant=NEW.tenant AND a.campaign=NEW.campaign
      AND (NEW.idempotent=1 OR (a.actor=NEW.actor AND a.approved_at=NEW.finished_at))))
BEGIN SELECT RAISE(ABORT,'Vínculo de recibo indisponível'); END;
CREATE TRIGGER campaign_revision_receipt_no_update BEFORE UPDATE ON ${table}
BEGIN SELECT RAISE(ABORT,'Recibo imutável'); END;
CREATE TRIGGER campaign_revision_receipt_no_delete BEFORE DELETE ON ${table}
BEGIN SELECT RAISE(ABORT,'Recibo imutável'); END;
`;

// Full business catalogue compiled from exact 0018 plus the SQL above.
export {FIXTURE_REVISION_RECEIPT_SCHEMA_PIN};
function assertSchema(db, expected) {
  const actual = createHash('sha256').update(JSON.stringify(mainCheckpointMigrationCatalogue(db))).digest('hex');
  if (actual !== expected) throw new Error('Catálogo de recibos 0019 incompatível.');
}

export default {
  id: '0019',
  name: 'campaign-revision-receipts',
  description: 'Recibos terminais imutáveis para revisão e aprovação em fixture offline.',
  reversible: false,
  up(db) {
    if (db.isTransaction !== true || db.prepare('PRAGMA foreign_keys').get().foreign_keys !== 1 ||
        db.prepare('PRAGMA recursive_triggers').get().recursive_triggers !== 1) throw new Error('Migração 0019 indisponível.');
    assertSchema(db, REVISION_IDENTITY_SCHEMA_PINS.target);
    if (db.prepare("SELECT 1 FROM campaign_schedule_stage_scope UNION ALL SELECT 1 FROM campaign_schedule_publish_scope LIMIT 1").get() ||
        db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Catálogo 0018 requer reconciliação.');
    db.exec('SAVEPOINT posta_revision_receipt_migration');
    try {
      db.exec(CAMPAIGN_REVISION_RECEIPT_SQL);
      assertSchema(db, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN);
      db.exec('RELEASE posta_revision_receipt_migration');
    } catch (error) {
      db.exec('ROLLBACK TO posta_revision_receipt_migration; RELEASE posta_revision_receipt_migration');
      throw error;
    }
  },
  validateSchema(db) { assertSchema(db, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN); },
};
