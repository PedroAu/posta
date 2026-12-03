// Additive migration 0013. Offline projections remain unbound until lineage
// qualification and an authenticated renewable validation select them.
// Existing approval payloads and their identities remain unchanged.
export const CAMPAIGN_REVISION_COMPACT_SQL=`
CREATE TABLE campaign_revision_compact(
 revision TEXT PRIMARY KEY NOT NULL,
 tenant TEXT NOT NULL,
 campaign TEXT NOT NULL,
 approval_id TEXT NOT NULL UNIQUE,
 projection_version INTEGER NOT NULL CHECK(projection_version=1),
 projection_json TEXT NOT NULL CHECK(json_valid(projection_json)),
 projection_sha256 TEXT NOT NULL CHECK(length(projection_sha256)=64),
 dependency_roots TEXT CHECK(dependency_roots IS NULL OR json_valid(dependency_roots)),
 source_global_root TEXT CHECK(source_global_root IS NULL OR length(source_global_root)=64),
 created_at TEXT NOT NULL,
 invalidated_at TEXT,
 invalidation_reason TEXT,
 CHECK((dependency_roots IS NULL)=(source_global_root IS NULL)),
 FOREIGN KEY(revision) REFERENCES campaign_revisions(id),
 FOREIGN KEY(approval_id) REFERENCES campaign_approvals(id)
);
CREATE TRIGGER compact_revision_no_replace BEFORE INSERT ON campaign_revision_compact
WHEN EXISTS(SELECT 1 FROM campaign_revision_compact WHERE revision=NEW.revision OR approval_id=NEW.approval_id)
BEGIN SELECT RAISE(ABORT,'Projeção compacta imutável'); END;
CREATE TRIGGER compact_revision_insert_guard BEFORE INSERT ON campaign_revision_compact
WHEN NOT EXISTS(SELECT 1 FROM campaign_revisions r JOIN campaign_approvals a ON a.revision=r.id AND a.tenant=r.tenant AND a.campaign=r.campaign WHERE r.id=NEW.revision AND r.tenant=NEW.tenant AND r.campaign=NEW.campaign AND a.id=NEW.approval_id AND r.invalidated_at IS NULL AND a.invalidated_at IS NULL)
 OR NEW.invalidated_at IS NOT NULL OR NEW.invalidation_reason IS NOT NULL
BEGIN SELECT RAISE(ABORT,'Projeção compacta sem aprovação atual'); END;
CREATE TRIGGER compact_revision_immutable BEFORE UPDATE ON campaign_revision_compact
WHEN NEW.revision IS NOT OLD.revision OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.approval_id IS NOT OLD.approval_id OR NEW.projection_version IS NOT OLD.projection_version OR NEW.projection_json IS NOT OLD.projection_json OR NEW.projection_sha256 IS NOT OLD.projection_sha256 OR NEW.dependency_roots IS NOT OLD.dependency_roots OR NEW.source_global_root IS NOT OLD.source_global_root OR NEW.created_at IS NOT OLD.created_at
 OR (OLD.invalidated_at IS NOT NULL AND (NEW.invalidated_at IS NOT OLD.invalidated_at OR NEW.invalidation_reason IS NOT OLD.invalidation_reason))
 OR NEW.invalidated_at IS NULL OR NEW.invalidation_reason IS NULL
BEGIN SELECT RAISE(ABORT,'Projeção compacta imutável'); END;
CREATE TRIGGER compact_revision_no_delete BEFORE DELETE ON campaign_revision_compact BEGIN SELECT RAISE(ABORT,'Projeção compacta imutável'); END;
CREATE TRIGGER compact_revision_invalidation AFTER UPDATE OF invalidated_at ON campaign_revisions WHEN NEW.invalidated_at IS NOT NULL
BEGIN UPDATE campaign_revision_compact SET invalidated_at=NEW.invalidated_at,invalidation_reason=coalesce(NEW.invalidation_reason,'revision_invalidated') WHERE revision=NEW.id AND invalidated_at IS NULL; END;
CREATE TRIGGER compact_approval_invalidation AFTER UPDATE OF invalidated_at ON campaign_approvals WHEN NEW.invalidated_at IS NOT NULL
BEGIN UPDATE campaign_revision_compact SET invalidated_at=NEW.invalidated_at,invalidation_reason=coalesce(NEW.invalidation_reason,'approval_invalidated') WHERE approval_id=NEW.id AND invalidated_at IS NULL; END;
`;

export const CAMPAIGN_REVISION_VALIDATION_SQL=`
CREATE TABLE campaign_revision_compact_state(
 revision TEXT PRIMARY KEY NOT NULL,
 tenant TEXT NOT NULL,campaign TEXT NOT NULL,approval_id TEXT NOT NULL,
 campaign_status TEXT NOT NULL,invalidated_at TEXT,invalidation_reason TEXT,
 FOREIGN KEY(revision) REFERENCES campaign_revision_compact(revision)
);
CREATE TRIGGER compact_state_populate AFTER INSERT ON campaign_revision_compact BEGIN
 INSERT INTO campaign_revision_compact_state SELECT NEW.revision,NEW.tenant,NEW.campaign,NEW.approval_id,json_extract(data,'$.status'),NULL,NULL FROM entities WHERE id=NEW.campaign AND tenant=NEW.tenant AND kind='campaigns';
END;
CREATE TRIGGER compact_state_insert_guard BEFORE INSERT ON campaign_revision_compact_state
WHEN EXISTS(SELECT 1 FROM campaign_revision_compact_state WHERE revision=NEW.revision) OR NOT EXISTS(SELECT 1 FROM campaign_revision_compact c JOIN entities e ON e.id=c.campaign AND e.tenant=c.tenant AND e.kind='campaigns' WHERE c.revision=NEW.revision AND c.tenant=NEW.tenant AND c.campaign=NEW.campaign AND c.approval_id=NEW.approval_id AND NEW.campaign_status IS json_extract(e.data,'$.status') AND NEW.invalidated_at IS c.invalidated_at AND NEW.invalidation_reason IS c.invalidation_reason)
BEGIN SELECT RAISE(ABORT,'Estado compacto divergente'); END;
CREATE TRIGGER compact_state_update_guard BEFORE UPDATE ON campaign_revision_compact_state
WHEN NEW.revision IS NOT OLD.revision OR NEW.tenant IS NOT OLD.tenant OR NEW.campaign IS NOT OLD.campaign OR NEW.approval_id IS NOT OLD.approval_id OR NOT EXISTS(SELECT 1 FROM campaign_revision_compact c LEFT JOIN entities e ON e.id=c.campaign AND e.tenant=c.tenant AND e.kind='campaigns' WHERE c.revision=NEW.revision AND NEW.invalidated_at IS c.invalidated_at AND NEW.invalidation_reason IS c.invalidation_reason AND (c.invalidated_at IS NOT NULL OR NEW.campaign_status IS json_extract(e.data,'$.status')))
BEGIN SELECT RAISE(ABORT,'Estado compacto divergente'); END;
CREATE TRIGGER compact_state_no_delete BEFORE DELETE ON campaign_revision_compact_state BEGIN SELECT RAISE(ABORT,'Estado compacto persistente'); END;
CREATE TRIGGER compact_state_revision_invalidation AFTER UPDATE OF invalidated_at ON campaign_revision_compact BEGIN
 UPDATE campaign_revision_compact_state SET invalidated_at=NEW.invalidated_at,invalidation_reason=NEW.invalidation_reason WHERE revision=NEW.revision;
END;
CREATE TRIGGER compact_state_campaign_status AFTER UPDATE OF data ON entities WHEN OLD.id=NEW.id AND OLD.tenant=NEW.tenant AND NEW.kind='campaigns' BEGIN
 UPDATE campaign_revision_compact_state SET campaign_status=json_extract(NEW.data,'$.status') WHERE tenant=NEW.tenant AND campaign=NEW.id AND invalidated_at IS NULL;
END;
CREATE TABLE campaign_revision_validations(
 id TEXT PRIMARY KEY NOT NULL,revision TEXT NOT NULL,tenant TEXT NOT NULL,campaign TEXT NOT NULL,
 projection_sha256 TEXT NOT NULL,dependency_roots TEXT NOT NULL CHECK(json_valid(dependency_roots)),
 member_index_root TEXT NOT NULL,schema_hash TEXT NOT NULL,eligible_count INTEGER NOT NULL CHECK(eligible_count>0),
 previous_validation TEXT,created_at TEXT NOT NULL,
 FOREIGN KEY(revision) REFERENCES campaign_revision_compact(revision)
);
CREATE TRIGGER compact_validation_insert_guard BEFORE INSERT ON campaign_revision_validations
WHEN EXISTS(SELECT 1 FROM campaign_revision_validations WHERE id=NEW.id) OR NOT EXISTS(SELECT 1 FROM campaign_revision_compact WHERE revision=NEW.revision AND tenant=NEW.tenant AND campaign=NEW.campaign AND projection_sha256=NEW.projection_sha256 AND invalidated_at IS NULL)
BEGIN SELECT RAISE(ABORT,'Validação compacta divergente'); END;
CREATE TRIGGER compact_validation_no_update BEFORE UPDATE ON campaign_revision_validations BEGIN SELECT RAISE(ABORT,'Validação append-only'); END;
CREATE TRIGGER compact_validation_no_delete BEFORE DELETE ON campaign_revision_validations BEGIN SELECT RAISE(ABORT,'Validação append-only'); END;
CREATE TABLE campaign_revision_validation_pages(
 validation_id TEXT NOT NULL,position INTEGER NOT NULL CHECK(position>=0),validated_count INTEGER NOT NULL CHECK(validated_count>=0),
 next_cursor TEXT,complete INTEGER NOT NULL CHECK(complete IN(0,1)),created_at TEXT NOT NULL,
 PRIMARY KEY(validation_id,position),FOREIGN KEY(validation_id) REFERENCES campaign_revision_validations(id)
);
CREATE TRIGGER compact_validation_page_guard BEFORE INSERT ON campaign_revision_validation_pages
WHEN EXISTS(SELECT 1 FROM campaign_revision_validation_pages WHERE validation_id=NEW.validation_id AND position=NEW.position)
 OR NOT EXISTS(SELECT 1 FROM campaign_revision_validations WHERE id=NEW.validation_id AND NEW.validated_count<=eligible_count AND (NEW.complete=0 OR NEW.validated_count=eligible_count))
 OR (NEW.position=0 AND (NEW.validated_count!=0 OR NEW.next_cursor IS NOT NULL OR NEW.complete!=0))
 OR (NEW.position>0 AND NOT EXISTS(SELECT 1 FROM campaign_revision_validation_pages WHERE validation_id=NEW.validation_id AND position=NEW.position-1 AND complete=0 AND NEW.validated_count>validated_count AND NEW.validated_count<=validated_count+128))
 OR (NEW.complete=1 AND NEW.next_cursor IS NOT NULL)
 OR (NEW.position>0 AND NEW.complete=0 AND NEW.next_cursor IS NULL)
BEGIN SELECT RAISE(ABORT,'Página compacta divergente'); END;
CREATE TRIGGER compact_validation_page_no_update BEFORE UPDATE ON campaign_revision_validation_pages BEGIN SELECT RAISE(ABORT,'Página append-only'); END;
CREATE TRIGGER compact_validation_page_no_delete BEFORE DELETE ON campaign_revision_validation_pages BEGIN SELECT RAISE(ABORT,'Página append-only'); END;
CREATE TABLE campaign_revision_validation_tip(revision TEXT PRIMARY KEY NOT NULL,validation_id TEXT NOT NULL,position INTEGER NOT NULL CHECK(position>=0));
CREATE TRIGGER compact_validation_tip_insert_guard BEFORE INSERT ON campaign_revision_validation_tip
WHEN EXISTS(SELECT 1 FROM campaign_revision_validation_tip WHERE revision=NEW.revision) OR NOT EXISTS(SELECT 1 FROM campaign_revision_validations v JOIN campaign_revision_validation_pages p ON p.validation_id=v.id WHERE v.revision=NEW.revision AND v.id=NEW.validation_id AND p.position=NEW.position AND v.previous_validation IS NULL)
BEGIN SELECT RAISE(ABORT,'Tip compacto divergente'); END;
CREATE TRIGGER compact_validation_tip_update_guard BEFORE UPDATE ON campaign_revision_validation_tip
WHEN NEW.revision IS NOT OLD.revision OR NOT EXISTS(SELECT 1 FROM campaign_revision_validations v JOIN campaign_revision_validation_pages p ON p.validation_id=v.id WHERE v.revision=NEW.revision AND v.id=NEW.validation_id AND p.position=NEW.position)
 OR NOT ((NEW.validation_id=OLD.validation_id AND NEW.position=OLD.position+1) OR (NEW.validation_id!=OLD.validation_id AND NEW.position=0 AND EXISTS(SELECT 1 FROM campaign_revision_validations WHERE id=NEW.validation_id AND previous_validation=OLD.validation_id)))
BEGIN SELECT RAISE(ABORT,'Tip compacto divergente'); END;
CREATE TRIGGER compact_validation_tip_no_delete BEFORE DELETE ON campaign_revision_validation_tip BEGIN SELECT RAISE(ABORT,'Tip compacto persistente'); END;
CREATE TABLE campaign_revision_validation_active(revision TEXT PRIMARY KEY NOT NULL,validation_id TEXT NOT NULL,position INTEGER NOT NULL CHECK(position>0));
CREATE TRIGGER compact_validation_active_insert_guard BEFORE INSERT ON campaign_revision_validation_active
WHEN EXISTS(SELECT 1 FROM campaign_revision_validation_active WHERE revision=NEW.revision) OR NOT EXISTS(SELECT 1 FROM campaign_revision_validation_tip t JOIN campaign_revision_validation_pages p ON p.validation_id=t.validation_id AND p.position=t.position JOIN campaign_revision_compact c ON c.revision=t.revision WHERE t.revision=NEW.revision AND t.validation_id=NEW.validation_id AND t.position=NEW.position AND p.complete=1 AND c.invalidated_at IS NULL)
BEGIN SELECT RAISE(ABORT,'Validação compacta incompleta'); END;
CREATE TRIGGER compact_validation_active_update_guard BEFORE UPDATE ON campaign_revision_validation_active
WHEN NEW.revision IS NOT OLD.revision OR NOT EXISTS(SELECT 1 FROM campaign_revision_validation_tip t JOIN campaign_revision_validation_pages p ON p.validation_id=t.validation_id AND p.position=t.position JOIN campaign_revision_compact c ON c.revision=t.revision WHERE t.revision=NEW.revision AND t.validation_id=NEW.validation_id AND t.position=NEW.position AND p.complete=1 AND c.invalidated_at IS NULL)
BEGIN SELECT RAISE(ABORT,'Validação compacta incompleta'); END;
CREATE TRIGGER compact_validation_active_no_delete BEFORE DELETE ON campaign_revision_validation_active BEGIN SELECT RAISE(ABORT,'Validação compacta persistente'); END;
`;
