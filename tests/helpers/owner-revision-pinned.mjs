import {createHash, hkdfSync} from 'node:crypto';
import {chmodSync, closeSync, constants, fstatSync, mkdtempSync, openSync, realpathSync, rmSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {backup} from 'node:sqlite';
import {canonicalOwnerSessionAnchorBytes} from '../../server/intake/owner-session-profile.mjs';
import {canonicalMainCheckpointV2AnchorBytes} from '../../server/intake/main-checkpoint-v2-anchor.mjs';

import {deriveMainCheckpointV2Key} from '../../server/intake/main-checkpoint-v2.mjs';
import {macV2,frameV2} from '../../server/intake/authenticated-row-multiset-v2.mjs';
import {verifyMainCheckpointMigrationMacs} from '../../server/intake/main-checkpoint-migration-contract.mjs';
import {REVISION_IDENTITY_SCHEMA_PINS} from '../../server/campaign-revision-identity-schema-compiled.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.from(JSON.stringify(value)+'\n');

// A negative vector with valid legacy V1 MACs from the very same two keys.
// The V1 manifest and rebuild digests are synthetic, never migration evidence.
export function substituteLegacyProof({source,target,body,files}) {
  const old = JSON.parse(source.anchorBytes), next = JSON.parse(target.anchorBytes);
  const statement = {
    installationId:old.installationId, tenantId:old.tenantId, storeId:old.storeId,
    sourceGenerationId:old.generationId, sourceEpochId:old.epochId, sourcePolicyVersion:old.policyVersion,
    sourceArtifactSha256:body.sourceFileSha256, sourceManifestSha256:'1'.repeat(64), sourceHead:body.sourceHead,
    targetGenerationId:next.generationId, targetEpochId:next.epochId, targetPolicyVersion:next.policyVersion,
    targetMainDev:next.mainDev, targetMainIno:next.mainIno, targetIntegrityKeySha256:next.integrityKeySha256,
    targetGenesis:body.targetGenesis, targetSchemaHash:next.checkpoint.schemaHash,
    targetIndexCatalogHash:next.checkpoint.indexCatalogHash, targetGenesisRoot:next.checkpoint.genesisRoot,
    handoverSha256:body.handoverSha256, authorityFinalizationSha256:body.finalizationSha256,
  };
  function tag(material,purpose,side,value) {
    const info = frameV2(['posta/main-checkpoint/migration-material/v1',purpose,side,old.installationId,old.tenantId,
      old.storeId,old.generationId,old.epochId,old.policyVersion,next.generationId,next.epochId,next.policyVersion]);
    const key = Buffer.from(hkdfSync('sha256',material,Buffer.alloc(0),info,32));
    try { return macV2(key,'posta/main-checkpoint/migration-material/mac/v1',purpose,side,bytes(value)); }
    finally { key.fill(0); }
  }
  const sourceKey = source.integrityKey, targetKey = target.integrityKey;
  const linkBytes = bytes({protocol:'POSTA_MAIN_CHECKPOINT_MIGRATION_LINK_V1',statement,
    sourceMac:tag(sourceKey,'link','source',statement), targetMac:tag(targetKey,'link','target',statement)});
  const seal = {protocol:'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1',migrationLinkSha256:sha(linkBytes),
    targetGenesisRoot:statement.targetGenesisRoot,targetSchemaHash:statement.targetSchemaHash,
    targetIndexCatalogHash:statement.targetIndexCatalogHash,rebuildEvidenceSha256:'2'.repeat(64)};
  const sealBytes = bytes({...seal,sealMac:tag(targetKey,'seal','target',seal)});
  verifyMainCheckpointMigrationMacs({sourceKey,targetKey,linkBytes,sealBytes});
  files.link = linkBytes;
  files.seal = sealBytes;
}

// Independent synthetic writer. No migration issuer in the server.
function materialize(pair, source, target, change) {
  const {verifiedHandover:handover, selection} = pair;
  const anchor = JSON.parse(target.anchorBytes);
  const references = anchor.protocol === 'POSTA_INTAKE_MAIN_ANCHOR_V5';
  const core = JSON.parse(target.anchorBytes);
  core.checkpoint.migrationLinkSha256 = core.checkpoint.migrationSealSha256 = '0'.repeat(64);
  function tag(entry, purpose, value) {
    const key = deriveMainCheckpointV2Key(entry.integrityKey, JSON.parse(entry.anchorBytes), 'migration');
    try { return macV2(key, 'posta/owner-revision/provenance/v1/'+purpose, bytes(value)); }
    finally { key.fill(0); }
  }
  const body = {
    protocol:references ? 'POSTA_OWNER_SESSION_V5_LINK_V1' : 'POSTA_OWNER_REVISION_V2_LINK_V1', planSha256:selection.planSha256,
    sourceCatalogueSha256:REVISION_IDENTITY_SCHEMA_PINS.target, targetCatalogueSha256:selection.catalogueSha256,
    sourceAnchorSha256:sha(source.anchorBytes), sourceFileSha256:sha(readFileSync(source.path)),
    sourceHead:handover.payload.oldHead, targetAnchorCoreSha256:sha(bytes(core)),
    targetFileSha256:sha(readFileSync(target.path)), targetGenesis:handover.payload.newGenesis,
    handoverSha256:handover.digest, signerSha256:handover.signerDigest,
    finalizationSha256:sha(pair.finalizationBytes), activationPermitted:false,
  };
  change?.('statement',body);
  const link = {...body, sourceMac:tag(source,'source-link',body), targetMac:tag(target,'target-link',body)};
  change?.('link',link);
  const sealBody = {protocol:references ? 'POSTA_OWNER_SESSION_V5_SEAL_V1' : 'POSTA_OWNER_REVISION_V2_SEAL_V1', migrationLinkSha256:sha(bytes(link)),
    targetGenesisRoot:anchor.checkpoint.genesisRoot, targetSchemaHash:anchor.checkpoint.schemaHash,
    targetIndexCatalogHash:anchor.checkpoint.indexCatalogHash, activationPermitted:false};
  const seal = {...sealBody, sealMac:tag(target,'target-seal',sealBody)};
  change?.('seal',seal);
  const files = {link:bytes(link), seal:bytes(seal)};
  change?.('files',{source,target,body,files});
  anchor.checkpoint.migrationLinkSha256 = sha(files.link);
  anchor.checkpoint.migrationSealSha256 = sha(files.seal);
  target.anchorBytes = references ? canonicalOwnerSessionAnchorBytes(anchor) : canonicalMainCheckpointV2AnchorBytes(anchor);
  return files;
}

// Copy both signed synthetic checkpoints to private, closed files. A fresh
// selection is necessary because the target anchor includes the real inode.
export async function pinSnapshots(t, pair, change, sessionKeys) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'owner-revision-'));
  const opened = [];
  t.after(() => {
    for (const fd of opened) closeSync(fd);
    rmSync(dir, {recursive:true, force:true});
  });
  async function pin({db, integrityKey, anchorBytes}, name) {
    const path = join(dir, name);
    await backup(db, path);
    chmodSync(path, 0o400);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    opened.push(fd);
    const {dev, ino} = fstatSync(fd, {bigint:true});
    const anchor = canonicalMainCheckpointV2AnchorBytes({...JSON.parse(anchorBytes),
      mainDev:String(dev), mainIno:String(ino)});
    return {path, fd, integrityKey, anchorBytes:anchor};
  }
  const source = await pin(pair.source, 'previous.sqlite');
  const target = await pin(pair.target, 'main.sqlite');
  if (sessionKeys) {
    const anchor = JSON.parse(target.anchorBytes);
    delete anchor.authFingerprintKeyId;
    delete anchor.authFingerprintKeySha256;
    target.anchorBytes = canonicalOwnerSessionAnchorBytes({...anchor,protocol:'POSTA_INTAKE_MAIN_ANCHOR_V5',
      sessionProfile:'owner-ref-v1',issueKeyId:'issue-lab',lookupKeyId:'lookup-lab',
      issueKeySha256:sha(sessionKeys.issueKey),lookupKeySha256:sha(sessionKeys.lookupKey)});
  }
  const files = materialize(pair,source,target,change);
  function proof(name) {
    const path = join(dir,name+'.json');
    writeFileSync(path,files[name],{flag:'wx', mode:0o400});
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    opened.push(fd);
    return {fd,path};
  }
  const provenance = {link:proof('link'),seal:proof('seal')};
  const {mainDev, mainIno} = JSON.parse(target.anchorBytes);
  const anchorSha256 = createHash('sha256').update(target.anchorBytes).digest('hex');
  return {...pair, source, target, provenance, selection:{...pair.selection, mainDev, mainIno, anchorSha256}};
}
