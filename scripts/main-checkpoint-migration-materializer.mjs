// Administrative preparation only. This module is intentionally outside the
// coordinator release graph; it issues no live-authority/admission capability.
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fstatSync, lstatSync, readSync, realpathSync } from 'node:fs';
import { requireSynchronousGuard } from '../server/intake/guard-result.mjs';
import { canonicalMainCheckpointMigrationStatement, canonicalMainCheckpointMigrationLink, canonicalMainCheckpointMigrationSeal } from '../server/intake/main-checkpoint-migration-contract.mjs';
import { canonicalMainCheckpointV2AnchorBytes, parseMainCheckpointAnchor } from '../server/intake/main-checkpoint-v2-anchor.mjs';
import { mainCheckpointSourceSchemaSha256, parseMainCheckpointSourceManifest, parseMainCheckpointMigrationPlan, parseMainCheckpointRebuildEvidence, parseMainCheckpointFinalizationEvidence, verifyMainCheckpointMigrationProvenance } from '../server/intake/main-checkpoint-migration-provenance.mjs';
import { verifyMainCheckpointV2PlannedMigrationCopy } from '../server/intake/main-checkpoint-v2-migration-plan.mjs';
import { verifyMainCheckpointV2MigrationCopy } from '../server/intake/main-checkpoint-v2-source-projection.mjs';
import { assertOperationalAuthorityHandoverClosed } from '../server/intake/operational-authority-handover-closed-contract.mjs';
import { createFreshnessJournalVerifier, inspectFreshnessJournal, closeFreshnessJournalVerifier } from '../server/intake/freshness-journal-verifier.mjs';

const fail = () => { throw new Error('Main checkpoint administrative preparation unavailable.'); };
const digest = raw => createHash('sha256').update(raw).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value) + '\n');
const headFields = ['position', 'version', 'commitment', 'snapshot'];
const head = value => Object.fromEntries(headFields.map(name => [name, value[name]]));
const frame = values => Buffer.concat(values.flatMap(value => { const data = Buffer.from(value), length = Buffer.alloc(4); length.writeUInt32BE(data.length); return [length, data]; }));
function mac(material, statement, purpose, side, payload) {
  const info = frame(['posta/main-checkpoint/migration-material/v1', purpose, side, statement.installationId, statement.tenantId, statement.storeId, statement.sourceGenerationId, statement.sourceEpochId, statement.sourcePolicyVersion, statement.targetGenerationId, statement.targetEpochId, statement.targetPolicyVersion]);
  const key = Buffer.from(hkdfSync('sha256', material, Buffer.alloc(0), info, 32));
  try { return createHmac('sha256', key).update(frame(['posta/main-checkpoint/migration-material/mac/v1', purpose, side, payload])).digest('hex'); }
  finally { key.fill(0); }
}
function identity(info) { return ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs'].map(name => String(info[name])).join(':'); }
function physical(db, fd) {
  const before = fstatSync(fd, { bigint: true });
  if (!before.isFile() || before.uid !== 0n || before.nlink !== 1n || before.size < 512n || (before.mode & 0o222n) !== 0n) fail();
  const files = db.prepare('PRAGMA database_list').all();
  if (files.some(row => !['main', 'temp'].includes(row.name))) fail();
  const filename = files.find(row => row.name === 'main')?.file;
  // Linux /proc ties the independently pinned descriptor to the SQLite file.
  // No caller-provided declaration can substitute for the physical relation.
  if (!filename || realpathSync(filename) !== realpathSync(`/proc/self/fd/${fd}`) || identity(lstatSync(filename, { bigint: true })) !== identity(before)) fail();
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { lstatSync(filename + suffix); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    fail();
  }
  const sum = createHash('sha256'), block = Buffer.alloc(1024 * 1024);
  try {
    let offset = 0;
    while (true) { const count = readSync(fd, block, 0, block.length, offset); if (!count) break; sum.update(block.subarray(0, count)); offset += count; }
    const after = fstatSync(fd, { bigint: true });
    if (identity(before) !== identity(after)) fail();
    return { info: before, identity: identity(before), sha256: sum.digest('hex') };
  } finally { block.fill(0); }
}
function journalConfig(source, genesis, maxJournalEntries) {
  return { db: source.db, installationId: source.installationId, storeId: source.storeId, generationId: source.generationId, epochId: source.epochId, policyVersion: source.policyVersion, integrityKey: source.integrityKey, genesis, maxRows: source.maxRows, maxBytes: source.maxBytes, maxJournalEntries, resourceKind: 'main', orderedSpool: false, assertFence: source.assertFence };
}

/** Validate physically sealed predecessor/successor copies and make canonical
 * materials for the root publisher. Both FDs must reference read-only snapshots
 * with WAL already integrated. The target already contains verified GENV2.
 * Caller owns containment; fence callbacks are internal administrative guards.
 * Historical finalization is inspected but NEVER upgraded to current authority.
 */
export async function materializeMainCheckpointMigration({ source, target, sourceFd, targetFd, sourceGenesis, maxJournalEntries, targetAnchor, verifiedHandover, finalizationBytes, migrationPlanBytes }) {
  if (process.platform !== 'linux' || process.geteuid?.() !== 0 || sourceFd === targetFd || ![source.integrityKey, target.integrityKey].every(value => value instanceof Uint8Array && value.byteLength === 32)) fail();
  const sourceKey = Buffer.from(source.integrityKey), targetKey = Buffer.from(target.integrityKey);
  let sourceDb, targetDb;
  const sourceOptions = { ...source, integrityKey: sourceKey }, targetOptions = { ...target, integrityKey: targetKey };
  const fence = () => { requireSynchronousGuard(source.assertFence(), 'Main checkpoint preparation unavailable.'); requireSynchronousGuard(target.assertFence(), 'Main checkpoint preparation unavailable.'); return true; };
  let verifier;
  try {
    fence();
    // Own these connections from the supplied, pinned descriptors. A caller's
    // SQLite object opened before a pathname replacement is never trusted.
    sourceDb = new DatabaseSync(`/proc/self/fd/${sourceFd}`, { readOnly: true });
    targetDb = new DatabaseSync(`/proc/self/fd/${targetFd}`, { readOnly: true });
    sourceOptions.db = sourceDb; targetOptions.db = targetDb;
    for (const db of [sourceDb, targetDb]) db.exec('PRAGMA trusted_schema=OFF; PRAGMA recursive_triggers=ON; PRAGMA query_only=ON');
    const handover = assertOperationalAuthorityHandoverClosed(verifiedHandover), p = handover.payload;
    const sourcePhysical = physical(sourceDb, sourceFd), targetPhysical = physical(targetDb, targetFd);
    if (sourcePhysical.info.dev === targetPhysical.info.dev && sourcePhysical.info.ino === targetPhysical.info.ino) fail();
    // Full V1 journal verification includes the old key, genesis, every entry
    // and the current physical V1 snapshot. Empty/forged heads are insufficient.
    verifier = createFreshnessJournalVerifier(journalConfig(sourceOptions, sourceGenesis, maxJournalEntries));
    sourceDb.exec('BEGIN');
    const verifiedSource = await inspectFreshnessJournal(verifier);
    closeFreshnessJournalVerifier(verifier); verifier = undefined;
    if (verifiedSource.journalVerified !== true || headFields.some(name => verifiedSource[name] !== p.oldHead[name])) fail();
    fence();
    targetDb.exec('BEGIN');
    const sourceSchema = mainCheckpointSourceSchemaSha256(sourceDb);
    const plan = migrationPlanBytes === undefined ? null : parseMainCheckpointMigrationPlan(migrationPlanBytes);
    const rebuildOptions = { source: sourceOptions, target: targetOptions, expectedSourceCommitment: p.oldHead.snapshot, expectedGenesisRoot: p.newGenesis.snapshot };
    const rebuilt = plan ? verifyMainCheckpointV2PlannedMigrationCopy({ ...rebuildOptions, plan }) : verifyMainCheckpointV2MigrationCopy(rebuildOptions);
    const currentTarget = targetDb.prepare('SELECT singleton,position,version,commitment,snapshot FROM posta_freshness_head').all();
    if (currentTarget.length !== 1 || currentTarget[0].singleton !== 1 || headFields.some(name => currentTarget[0][name] !== p.newGenesis[name]) || targetDb.prepare('SELECT 1 FROM posta_freshness_log LIMIT 1').get()) fail();
    const sourceManifestBytes = bytes({ protocol: 'POSTA_MAIN_CHECKPOINT_SOURCE_MANIFEST_V1', installationId: source.installationId, tenantId: targetAnchor.tenantId, storeId: 'main', generationId: source.generationId, epochId: source.epochId, policyVersion: source.policyVersion, sourceArtifactSha256: sourcePhysical.sha256, sourceArtifactSize: String(sourcePhysical.info.size), sourceArtifactDev: String(sourcePhysical.info.dev), sourceArtifactIno: String(sourcePhysical.info.ino), sourceKeySha256: digest(sourceKey), sourceHead: head(p.oldHead), sourceSchemaSha256: sourceSchema });
    parseMainCheckpointSourceManifest(sourceManifestBytes);
    const rebuildBytes = bytes({ protocol: plan ? 'POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V2' : 'POSTA_MAIN_CHECKPOINT_REBUILD_EVIDENCE_V1', installationId: target.installationId, tenantId: targetAnchor.tenantId, storeId: 'main', sourceManifestSha256: digest(sourceManifestBytes), sourceHead: head(p.oldHead), targetGenerationId: target.generationId, targetEpochId: target.epochId, targetPolicyVersion: target.policyVersion, targetMainDev: String(targetPhysical.info.dev), targetMainIno: String(targetPhysical.info.ino), targetGenesisRoot: p.newGenesis.snapshot, targetSchemaHash: rebuilt.schemaHash, targetIndexCatalogHash: rebuilt.indexCatalogHash, sourceRebuildRoot: rebuilt.sourceRebuildRoot, targetRebuildRoot: rebuilt.targetRebuildRoot, ...(plan ? { migrationPlanSha256: digest(migrationPlanBytes) } : {}) });
    parseMainCheckpointRebuildEvidence(rebuildBytes); parseMainCheckpointFinalizationEvidence(finalizationBytes);
    const statement = { installationId: target.installationId, tenantId: targetAnchor.tenantId, storeId: 'main', sourceGenerationId: source.generationId, sourceEpochId: source.epochId, sourcePolicyVersion: source.policyVersion, sourceArtifactSha256: sourcePhysical.sha256, sourceManifestSha256: digest(sourceManifestBytes), sourceHead: head(p.oldHead), targetGenerationId: target.generationId, targetEpochId: target.epochId, targetPolicyVersion: target.policyVersion, targetMainDev: String(targetPhysical.info.dev), targetMainIno: String(targetPhysical.info.ino), targetIntegrityKeySha256: digest(targetKey), targetGenesis: head(p.newGenesis), targetSchemaHash: rebuilt.schemaHash, targetIndexCatalogHash: rebuilt.indexCatalogHash, targetGenesisRoot: p.newGenesis.snapshot, handoverSha256: handover.digest, authorityFinalizationSha256: digest(finalizationBytes) };
    const body = canonicalMainCheckpointMigrationStatement(statement);
    const linkBytes = canonicalMainCheckpointMigrationLink({ protocol: 'POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1', statement, sourceMac: mac(sourceKey, statement, 'link', 'source', body), targetMac: mac(targetKey, statement, 'link', 'target', body) });
    const sealStatement = { protocol: 'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1', migrationLinkSha256: digest(linkBytes), targetGenesisRoot: statement.targetGenesisRoot, targetSchemaHash: statement.targetSchemaHash, targetIndexCatalogHash: statement.targetIndexCatalogHash, rebuildEvidenceSha256: digest(rebuildBytes) };
    const sealBytes = canonicalMainCheckpointMigrationSeal({ ...sealStatement, sealMac: mac(targetKey, statement, 'seal', 'target', bytes(sealStatement)) });
    const anchorBytes = canonicalMainCheckpointV2AnchorBytes({ ...targetAnchor, protocol: targetAnchor.authFingerprintKeyId===undefined?'POSTA_INTAKE_MAIN_ANCHOR_V3':'POSTA_INTAKE_MAIN_ANCHOR_V4', mainDev: statement.targetMainDev, mainIno: statement.targetMainIno, integrityKeySha256: statement.targetIntegrityKeySha256, genesis: statement.targetGenesis, checkpoint: { protocol: 'POSTA_MAIN_MERKLE_V2', genesisRoot: statement.targetGenesisRoot, schemaHash: statement.targetSchemaHash, indexCatalogHash: statement.targetIndexCatalogHash, migrationSealSha256: digest(sealBytes), migrationLinkSha256: digest(linkBytes) } });
    const anchor = parseMainCheckpointAnchor(anchorBytes);
    // Round-trip verification uses the same pure contract as the host loader,
    // including signed handover, GENV2 HMAC and historical finalization inspector.
    verifyMainCheckpointMigrationProvenance({ anchor, linkBytes, sealBytes, sourceManifestBytes, rebuildBytes, finalizationBytes, migrationPlanBytes, sourceKey, targetKey, verifiedHandover });
    sourceDb.exec('ROLLBACK'); targetDb.exec('ROLLBACK');
    fence();
    for (const [db, fd, pinned] of [[sourceDb, sourceFd, sourcePhysical], [targetDb, targetFd, targetPhysical]]) {
      const current = physical(db, fd);
      if (current.identity !== pinned.identity || current.sha256 !== pinned.sha256) fail();
    }
    return Object.freeze({ materials: Object.freeze({ 'source-manifest.json': sourceManifestBytes, 'rebuild-evidence.json': rebuildBytes, 'finalization-evidence.json': Buffer.from(finalizationBytes), 'link.json': linkBytes, 'seal.json': sealBytes, 'anchor.json': anchorBytes, ...(plan ? { 'migration-plan.json': Buffer.from(migrationPlanBytes) } : {}) }), snapshotVerified: true, authorityCurrent: false, admission: false, send: false });
  } finally {
    try {
      if (verifier) closeFreshnessJournalVerifier(verifier);
      for (const db of [sourceDb, targetDb]) if (db?.isTransaction) db.exec('ROLLBACK');
    } finally {
      sourceKey.fill(0); targetKey.fill(0);
      try { sourceDb?.close(); } finally { targetDb?.close(); }
    }
  }
}
