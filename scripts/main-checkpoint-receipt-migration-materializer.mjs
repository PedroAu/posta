import { createHash, timingSafeEqual } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { capturePlainData } from '../server/plain-data.mjs';
import { macV2 } from '../server/intake/authenticated-row-multiset-v2.mjs';
import {
  authenticateMainCheckpointV2JournalHead, closeFreshnessJournalVerifier, createMainCheckpointV2JournalHeadVerifier,
} from '../server/intake/freshness-journal-verifier.mjs';
import { requireSynchronousGuard } from '../server/intake/guard-result.mjs';
import {
  closeMainCheckpointV2Gateway, describeMainCheckpointV2Gateway, openMainCheckpointV2Gateway,
} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {
  deriveMainCheckpointV2Key, inspectMainCheckpointV2Catalogue, mainCheckpointV2Identity, scanMainCheckpointV2Table,
} from '../server/intake/main-checkpoint-v2.mjs';
import { verifyOperationalAuthorityGenerationGenesisV2 } from '../server/intake/operational-authority-generation-genesis-v2.mjs';
import { assertOperationalAuthorityHandoverClosed } from '../server/intake/operational-authority-handover-closed-contract.mjs';
import {
  applyPersistentRowChangesV2, closePersistentRowMultisetV2, initializePersistentRowMultisetV2, openPersistentRowMultisetV2,
} from '../server/intake/persistent-row-multiset-v2.mjs';
import { buildScheduleIndexesV2 } from '../server/intake/schedule-index-catalogue-v2.mjs';
import { checkpointBusinessCatalogueHashV2 } from '../server/intake/stage-revision-identity-schema-v2.mjs';
import { describeMainReceiptMigrationPlan, openMainReceiptMigrationScratch } from './main-checkpoint-receipt-migration-plan.mjs';

const failure = () => { throw new Error('Materialização candidata offline 0019 indisponível.'); };
const sha = value => createHash('sha256').update(value).digest('hex');
const candidateFile = 'candidate-main.sqlite';
const manifestName = 'candidate-manifest.json', evidenceName = 'candidate-evidence.json', handoverName = 'candidate-handover.json';
const linkName = 'candidate-link.json', sealName = 'candidate-seal.json', anchorName = 'candidate-anchor.json', completionName = 'candidate-complete.json';
const headFields = ['position', 'version', 'commitment', 'snapshot'];
const checkpointFields = ['installationId', 'storeId', 'generationId', 'epochId', 'policyVersion', 'integrityKey', 'maxRows', 'maxBytes'];
const identityFields = [...checkpointFields.slice(0, 5), 'tenantId'];
const versionFields = ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
const pick = (value, fields) => Object.fromEntries(fields.map(name => [name, value[name]]));
const equal = (a, b, fields) => fields.every(name => a?.[name] === b?.[name]);
const canonical = value => Buffer.from(JSON.stringify(value) + '\n');
const fixtureFlags = Object.freeze({candidateOnly:true,authorityCurrent:false,activationPermitted:false});
const noFollow = constants.O_NOFOLLOW | constants.O_CLOEXEC;

function requireFixture() {
  if (process.platform !== 'linux' || process.env.NODE_ENV !== 'test' || process.env.POSTA_TEST_SLICE !== '1' ||
      process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined) failure();
}

function checkFence(assertFence) {
  requireSynchronousGuard(assertFence(), 'Materialização candidata offline 0019 indisponível.');
}

function requireNoSidecars(path) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    try { lstatSync(path + suffix); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    failure();
  }
}

function fileVersion(fd, path) {
  const stat = fstatSync(fd, {bigint:true}), named = lstatSync(path, {bigint:true});
  if (!stat.isFile() || !named.isFile() || !equal(stat, named, versionFields) ||
      realpathSync(path) !== path || stat.nlink !== 1n || stat.uid !== BigInt(process.getuid()) ||
      stat.gid !== BigInt(process.getgid()) || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) failure();
  requireNoSidecars(path);
  return Object.fromEntries(versionFields.map(field => [field, String(stat[field])]));
}

function digestFd(fd) {
  const hash = createHash('sha256'), block = Buffer.alloc(65536);
  try {
    let offset = 0;
    for (let count; (count = readSync(fd, block, 0, block.length, offset)) > 0; offset += count) {
      hash.update(block.subarray(0, count));
    }
    return hash.digest('hex');
  } finally { block.fill(0); }
}

function sealedFile(fd, path) {
  const version = fileVersion(fd, path);
  if ((BigInt(version.mode) & 0o7777n) !== 0o444n || BigInt(version.size) < 512n) failure();
  const digest = digestFd(fd);
  if (!equal(version, fileVersion(fd, path), versionFields)) failure();
  return Object.freeze({path,...version,sha256:digest});
}

export function inspectReceiptMigrationSealedFile(path) {
  requireFixture();
  if (!isAbsolute(path)) failure();
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  try { return sealedFile(fd, path); } finally { closeSync(fd); }
}

function verifyFile(fd, expected) {
  const observed = sealedFile(fd, expected.path);
  if (!equal(observed, expected, [...versionFields, 'sha256'])) failure();
  return observed;
}

function openSealedDatabase(fd, path) {
  const db = new DatabaseSync(`file:/proc/self/fd/${fd}?mode=ro&immutable=1`, {readOnly:true});
  try {
    const files = db.prepare('PRAGMA database_list').all();
    if (files.length !== 1 || files[0].name !== 'main' || files[0].file !== path) failure();
    return db;
  } catch (error) { db.close(); throw error; }
}

export function assertReceiptMigrationSealedDescriptor(fd, expected) {
  requireFixture();
  return verifyFile(fd, expected);
}

export function openReceiptMigrationSealedDescriptorDatabase(fd, expected) {
  assertReceiptMigrationSealedDescriptor(fd, expected);
  return openSealedDatabase(fd, expected.path);
}

function artifactMac(options, label, body) {
  const key = deriveMainCheckpointV2Key(options.integrityKey, options, 'migration');
  try { return macV2(key, label, body); } finally { key.fill(0); }
}

function validateProposal({source, target, plan, evidence, verifiedHandover}) {
  requireFixture();
  const canonicalPlan = describeMainReceiptMigrationPlan({sourceSchemaVersion:'0018',targetSchemaVersion:'0019'});
  const proposedPlan = capturePlainData(plan, Object.keys(canonicalPlan));
  const handover = assertOperationalAuthorityHandoverClosed(verifiedHandover);
  const old = handover.payload.oldHead, next = handover.payload.newGenesis;
  if (Object.keys(canonicalPlan).some(key => canonicalPlan[key] !== proposedPlan[key]) ||
      !(source.integrityKey instanceof Uint8Array) || source.integrityKey.byteLength !== 32 ||
      !(target.integrityKey instanceof Uint8Array) || target.integrityKey.byteLength !== 32 ||
      timingSafeEqual(source.integrityKey, target.integrityKey) ||
      ['installationId','tenantId','storeId'].some(key => source[key] !== target[key]) ||
      source.generationId === target.generationId || source.epochId === target.epochId ||
      !equal(evidence?.source?.identity, source, identityFields) || !equal(evidence?.target?.identity, target, identityFields) ||
      evidence.protocol !== 'POSTA_MAIN_RECEIPT_MIGRATION_EVIDENCE_V1' || evidence.version !== 1 ||
      evidence.planSha256 !== canonicalPlan.planSha256 || evidence.candidateOnly !== true ||
      evidence.authorityVerified !== false || evidence.activationPermitted !== false || evidence.target.receiptCount !== 0 ||
      handover.payload.installationId !== source.installationId || handover.payload.storeId !== source.storeId ||
      handover.payload.oldGenerationId !== source.generationId || handover.payload.oldEpochId !== source.epochId ||
      handover.payload.newGenerationId !== target.generationId || handover.payload.newEpochId !== target.epochId ||
      !equal(old, evidence.source.head, headFields) || next.snapshot !== evidence.target.projectedRoot) failure();
  const {sourceMac, targetMac, evidenceSha256, ...statement} = evidence;
  const body = JSON.stringify(statement);
  if (evidenceSha256 !== sha(body) ||
      sourceMac !== artifactMac(source, 'posta/main-receipt-migration/v1/source', body) ||
      targetMac !== artifactMac(target, 'posta/main-receipt-migration/v1/target', body)) failure();
  const genesis = verifyOperationalAuthorityGenerationGenesisV2(handover.payload, target.integrityKey).newGenesis;
  return {plan:canonicalPlan, evidence, handover, genesis};
}

function seedPersistentCandidate(scratch, target, proposal, assertFence) {
  const config = {...pick(target, checkpointFields), db:scratch, assertFence};
  const key = deriveMainCheckpointV2Key(config.integrityKey, config), scope = mainCheckpointV2Identity(config);
  try {
    scratch.exec('BEGIN');
    for (const table of inspectMainCheckpointV2Catalogue(config).tables) {
      const namespace = macV2(key, 'posta/main-v2/table-context', scope, table.name);
      const tree = openPersistentRowMultisetV2({...config, integrityKey:key, namespace, tree:table.name, maxRowBytes:config.maxBytes});
      try {
        let root = initializePersistentRowMultisetV2(tree);
        for (const row of scanMainCheckpointV2Table(scratch, table)) root = applyPersistentRowChangesV2(tree, root, [{kind:'insert',row}]);
      } finally { closePersistentRowMultisetV2(tree); }
    }
    buildScheduleIndexesV2({...config, sourceDb:scratch, storeDb:scratch, key, scope});
    scratch.prepare('INSERT INTO main.posta_freshness_head VALUES(1,?,?,?,?)')
      .run(...headFields.map(name => proposal.genesis[name]));
    scratch.exec('COMMIT');
  } finally {
    if (scratch.isTransaction) scratch.exec('ROLLBACK');
    key.fill(0);
  }
}

function auditCandidate(fd, path, target, proposal, assertFence) {
  const db = openSealedDatabase(fd, path);
  const config = {...pick(target, checkpointFields), db, assertFence, genesis:proposal.genesis,
    maxJournalEntries:1, resourceKind:'main', orderedSpool:false};
  let headVerifier, gateway;
  try {
    headVerifier = createMainCheckpointV2JournalHeadVerifier(config);
    db.exec('BEGIN');
    const authenticated = authenticateMainCheckpointV2JournalHead(headVerifier);
    if (!equal(authenticated, proposal.genesis, headFields) || authenticated.count !== 0 ||
        checkpointBusinessCatalogueHashV2(db) !== proposal.plan.targetBusinessCatalogue ||
        db.prepare('SELECT 1 FROM main.campaign_revision_receipts LIMIT 1').get() ||
        db.prepare('PRAGMA foreign_key_check').get()) failure();
    gateway = openMainCheckpointV2Gateway({...config, expectedRoot:proposal.genesis.snapshot});
    const catalogue = describeMainCheckpointV2Gateway(gateway);
    if (!equal(catalogue, proposal.evidence.target, ['schemaHash','indexCatalogHash'])) failure();
  } finally {
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    if (headVerifier) closeFreshnessJournalVerifier(headVerifier);
    db.close();
  }
}

function materials(proposal, source, target, sourcePin, targetPin) {
  const {evidence, handover, genesis, plan} = proposal;
  const handoverBytes = canonical({payload:handover.payload,digest:handover.digest,signature:handover.signature,signerDigest:handover.signerDigest});
  const evidenceBytes = canonical(evidence);
  const manifest = canonical({
    protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_MANIFEST_V1',
    source:sourcePin, target:targetPin,
    oldHead:evidence.source.head, newGenesis:genesis, planSha256:plan.planSha256,
    sourceBusinessCatalogue:plan.sourceBusinessCatalogue, targetBusinessCatalogue:plan.targetBusinessCatalogue,
    sourceSchemaHash:evidence.source.schemaHash, sourceIndexCatalogHash:evidence.source.indexCatalogHash,
    targetSchemaHash:evidence.target.schemaHash, targetIndexCatalogHash:evidence.target.indexCatalogHash,
    sourceKeySha256:sha(source.integrityKey), targetKeySha256:sha(target.integrityKey),
    evidenceSha256:sha(evidenceBytes), handoverSha256:sha(handoverBytes), ...fixtureFlags,
  });
  const linkBody = {protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_LINK_V1',manifestSha256:sha(manifest),...fixtureFlags};
  const link = canonical({...linkBody,
    sourceMac:artifactMac(source, 'posta/main-receipt-candidate/v1/source-link', canonical(linkBody)),
    targetMac:artifactMac(target, 'posta/main-receipt-candidate/v1/target-link', canonical(linkBody)),
  });
  const sealBody = {protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_SEAL_V1',linkSha256:sha(link),...fixtureFlags};
  const seal = canonical({...sealBody,targetMac:artifactMac(target,'posta/main-receipt-candidate/v1/seal',canonical(sealBody))});
  const anchor = canonical({protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_ANCHOR_V1',identity:evidence.target.identity,
    genesis,mainDev:targetPin.dev,mainIno:targetPin.ino,mainSha256:targetPin.sha256,sealSha256:sha(seal),...fixtureFlags});
  const completion = canonical({protocol:'POSTA_MAIN_RECEIPT_CANDIDATE_COMPLETE_V1',anchorSha256:sha(anchor),...fixtureFlags});
  return new Map([
    [manifestName,manifest],[evidenceName,evidenceBytes],[handoverName,handoverBytes],
    [linkName,link],[sealName,seal],[anchorName,anchor],[completionName,completion],
  ]);
}

function directoryVersion(path) {
  const info = lstatSync(path,{bigint:true});
  if (!info.isDirectory() || realpathSync(path) !== path || (info.mode & 0o7777n) !== 0o700n ||
      info.uid !== BigInt(process.getuid()) || info.gid !== BigInt(process.getgid())) failure();
  return pick(info,['dev','ino','uid','gid','mode']);
}

function writeMaterial(path, bytes) {
  const fd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|noFollow,0o400);
  try { writeFileSync(fd,bytes); fsyncSync(fd); } finally { closeSync(fd); }
}

function compareMaterials(directory, expected) {
  const actual = readdirSync(directory).sort();
  const names = [candidateFile,...expected.keys()].sort();
  if (actual.length !== names.length || names.some((name,index) => name !== actual[index])) failure();
  for (const [name, bytes] of expected) {
    const path = join(directory,name), fd = openSync(path,constants.O_RDONLY|noFollow);
    try {
      const version = fileVersion(fd,path);
      if ((BigInt(version.mode)&0o7777n) !== 0o400n || BigInt(version.size) !== BigInt(bytes.length) ||
          !readFileSync(fd).equals(bytes) || !equal(version,fileVersion(fd,path),versionFields)) failure();
    } finally { closeSync(fd); }
  }
}

function result(directory, targetFile, proposal, expected) {
  const materialDigests=Object.freeze([...expected].map(([name,bytes])=>Object.freeze({name,sha256:sha(bytes),size:bytes.length})));
  return Object.freeze({directory,targetFile,genesis:proposal.genesis,materialDigests,e2MaterialsSha256:sha(canonical(materialDigests)),...fixtureFlags});
}

function assertCandidateMaterialDigests(directory,verified,extraNames){
  const digests=verified.materialDigests;
  const orderedNames=[manifestName,evidenceName,handoverName,linkName,sealName,anchorName,completionName];
  const filenames=readdirSync(directory).sort();
  const names=[candidateFile,...orderedNames,...extraNames].sort();
  if (!Array.isArray(digests) || digests.length!==orderedNames.length ||
      orderedNames.some((name,index)=>name!==digests[index]?.name) ||
      sha(canonical(digests))!==verified.e2MaterialsSha256 || filenames.length!==names.length ||
      names.some((name,index)=>name!==filenames[index])) failure();
  for (const record of digests) {
    const path=join(directory,record.name),fd=openSync(path,constants.O_RDONLY|noFollow);
    try {
      const version=fileVersion(fd,path);
      if ((BigInt(version.mode)&0o7777n)!==0o400n || BigInt(version.size)!==BigInt(record.size) ||
          digestFd(fd)!==record.sha256 || !equal(version,fileVersion(fd,path),versionFields)) failure();
    } finally { closeSync(fd); }
  }
}

export function assertReceiptMigrationCandidateMaterialDigests(directory,verified){
  requireFixture();
  assertCandidateMaterialDigests(directory,verified,[]);
}

// C3a keeps the sealed inventory except for SQLite's pinned rollback journal,
// only on its original local writable DELETE-mode transaction.
export function assertSeededReviewCandidateMaterialDigests(directory,verified,db,journalFd){
  requireFixture();
  if(db.isTransaction!==true||db.prepare('PRAGMA query_only').get().query_only!==0||
     db.prepare('PRAGMA journal_mode').get().journal_mode!=='delete'||
     db.prepare('PRAGMA database_list').get()?.file!==join(directory,candidateFile))failure();
  const journalName=candidateFile+'-journal',path=join(directory,journalName);
  const journal=fileVersion(journalFd,path);
  if((BigInt(journal.mode)&0o7777n)!==0o600n)failure();
  assertCandidateMaterialDigests(directory,verified,[journalName]);
  if(!equal(journal,fileVersion(journalFd,path),versionFields))failure();
}

export async function materializeMainReceiptMigrationCandidate(input) {
  const {source,target,sourcePin,outputDirectory,assertFence} = input;
  const proposal = validateProposal(input);
  if (!isAbsolute(outputDirectory) || !isAbsolute(sourcePin.path)) failure();
  checkFence(assertFence);
  const sourceFd = openSync(sourcePin.path,constants.O_RDONLY|noFollow);
  let sourceDb, scratch, targetFd, ownedDirectory;
  try {
    const original = verifyFile(sourceFd,sourcePin);
    sourceDb = openSealedDatabase(sourceFd,sourcePin.path);
    const projection = await openMainReceiptMigrationScratch({
      source:{...source,db:sourceDb,assertFence},target,plan:proposal.plan,expectedHead:proposal.evidence.source.head,
    });
    scratch = projection.scratch;
    if (JSON.stringify(projection.evidence) !== JSON.stringify(proposal.evidence)) failure();
    verifyFile(sourceFd,original);
    seedPersistentCandidate(scratch,target,proposal,assertFence);
    checkFence(assertFence);

    mkdirSync(outputDirectory,{mode:0o700});
    ownedDirectory = directoryVersion(outputDirectory);
    const path=join(outputDirectory,candidateFile);
    targetFd=openSync(path,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|noFollow,0o600);
    const allocated=fileVersion(targetFd,path);
    await backup(scratch,`/proc/self/fd/${targetFd}`);
    if (!equal(allocated,fileVersion(targetFd,path),['dev','ino','uid','gid','nlink','mode'])) failure();
    fchmodSync(targetFd,0o444);
    fsyncSync(targetFd);
    closeSync(targetFd);
    targetFd=undefined;
    targetFd=openSync(path,constants.O_RDONLY|noFollow);
    const targetFile=sealedFile(targetFd,path);
    if (!equal(allocated,targetFile,['dev','ino','uid','gid','nlink']) || equal(original,targetFile,['dev','ino'])) failure();
    auditCandidate(targetFd,path,target,proposal,assertFence);

    const expected=materials(proposal,source,target,original,targetFile);
    for (const [name, bytes] of expected) {
      checkFence(assertFence);
      if (!equal(ownedDirectory,directoryVersion(outputDirectory),Object.keys(ownedDirectory))) failure();
      if (name===sealName || name===completionName) {
        verifyFile(sourceFd,original);
        verifyFile(targetFd,targetFile);
      }
      writeMaterial(join(outputDirectory,name),bytes);
    }
    checkFence(assertFence);
    compareMaterials(outputDirectory,expected);
    verifyFile(sourceFd,original);
    verifyFile(targetFd,targetFile);
    const dirFd=openSync(outputDirectory,constants.O_RDONLY|constants.O_DIRECTORY|noFollow);
    try {
      if (!equal(ownedDirectory,fstatSync(dirFd,{bigint:true}),Object.keys(ownedDirectory))) failure();
      fsyncSync(dirFd);
    } finally { closeSync(dirFd); }
    const parentFd=openSync(dirname(outputDirectory),constants.O_RDONLY|constants.O_DIRECTORY|noFollow);
    try { fsyncSync(parentFd); } finally { closeSync(parentFd); }
    return result(outputDirectory,targetFile,proposal,expected);
  } catch (error) {
    if (ownedDirectory) {
      try {
        if (equal(ownedDirectory,directoryVersion(outputDirectory),Object.keys(ownedDirectory))) rmSync(outputDirectory,{recursive:true});
      } catch { /* A changed directory cannot be cleaned by this invocation. */ }
    }
    throw error;
  } finally {
    if (targetFd !== undefined) closeSync(targetFd);
    scratch?.close();
    sourceDb?.close();
    closeSync(sourceFd);
  }
}

export function verifyMainReceiptMigrationCandidate(input) {
  requireFixture();
  if (!isAbsolute(input.outputDirectory) || !isAbsolute(input.sourcePin.path)) failure();
  const sourceFd=openSync(input.sourcePin.path,constants.O_RDONLY|noFollow);
  let targetFd;
  try {
    targetFd=openSync(join(input.outputDirectory,candidateFile),constants.O_RDONLY|noFollow);
    return verifyMainReceiptMigrationCandidatePinned(input,sourceFd,targetFd);
  } finally {
    if (targetFd !== undefined) closeSync(targetFd);
    closeSync(sourceFd);
  }
}

// The F0 reader already owns these descriptors. Reuse both throughout the
// audit so a pathname reopen cannot substitute either file between proofs.
export function verifyMainReceiptMigrationCandidatePinned(input,sourceFd,targetFd) {
  const {source,target,sourcePin,outputDirectory,assertFence} = input;
  const proposal=validateProposal(input);
  if (!isAbsolute(outputDirectory) || !isAbsolute(sourcePin.path)) failure();
  checkFence(assertFence);
  const directory=directoryVersion(outputDirectory), path=join(outputDirectory,candidateFile);
  const original=verifyFile(sourceFd,sourcePin), targetFile=sealedFile(targetFd,path);
  if (equal(original,targetFile,['dev','ino'])) failure();
  const expected=materials(proposal,source,target,original,targetFile);
  compareMaterials(outputDirectory,expected);
  auditCandidate(targetFd,path,target,proposal,assertFence);
  checkFence(assertFence);
  verifyFile(sourceFd,original);
  verifyFile(targetFd,targetFile);
  compareMaterials(outputDirectory,expected);
  if (!equal(directory,directoryVersion(outputDirectory),Object.keys(directory))) failure();
  return result(outputDirectory,targetFile,proposal,expected);
}

// The activation binding supplies the authenticated original 0444 inode/image
// pin. A live fixture MAIN can have a later root on the same inode.
export function verifyMainReceiptMigrationHistoricalMaterials(input, originalTarget) {
  const {source,target,sourcePin,outputDirectory,assertFence} = input;
  const proposal=validateProposal(input);
  if (!isAbsolute(outputDirectory)||!isAbsolute(sourcePin.path)||originalTarget.path!==join(outputDirectory,candidateFile)) failure();
  checkFence(assertFence);
  const directory=directoryVersion(outputDirectory);
  const sourceFd=openSync(sourcePin.path,constants.O_RDONLY|noFollow);
  try {
    const original=verifyFile(sourceFd,sourcePin);
    const expected=materials(proposal,source,target,original,originalTarget);
    compareMaterials(outputDirectory,expected);
    checkFence(assertFence);
    verifyFile(sourceFd,original);
    if (!equal(directory,directoryVersion(outputDirectory),Object.keys(directory))) failure();
    return result(outputDirectory,originalTarget,proposal,expected);
  } finally { closeSync(sourceFd); }
}
