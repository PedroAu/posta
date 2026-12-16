// Closed V2 -> V2 evidence only, distinct from the ADR-019 V1 predecessor
// and from the offline candidate. See owner-revision-provenance-20261216.md.
import { createHash, timingSafeEqual } from 'node:crypto';
import { readSync } from 'node:fs';
import { REVISION_IDENTITY_SCHEMA_PINS } from '../campaign-revision-identity-schema-compiled.mjs';
import { macV2 } from './authenticated-row-multiset-v2.mjs';
import { deriveMainCheckpointV2Key } from './main-checkpoint-v2.mjs';
import {canonicalOwnerSessionAnchorBytes} from './owner-session-profile.mjs';
import { canonicalMainCheckpointV2AnchorBytes } from './main-checkpoint-v2-anchor.mjs';
import { assertOperationalAuthorityHandoverClosed } from './operational-authority-handover-closed-contract.mjs';

const fail = () => { throw new Error('Procedência da revisão indisponível.'); };
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const encode = value => Buffer.from(JSON.stringify(value)+'\n');
const head = ({position, version, commitment, snapshot}) => ({position, version, commitment, snapshot});

// Positional reads leave borrowed offsets intact. The same descriptor checks
// used by the SQLite loader remain live through the last authority response.
function read({fd, size}, fence, hashOnly) {
  const hash = hashOnly ? createHash('sha256') : undefined;
  if (!hash && size > 16384) fail();
  const bytes = Buffer.alloc(hash ? 65536 : size);
  try {
    for (let offset = 0; offset < size;) {
      if (fence() !== true) fail();
      const count = readSync(fd, bytes, hash ? 0 : offset, Math.min(bytes.length, size-offset), offset);
      if (!count) fail();
      hash?.update(bytes.subarray(0,count));
      offset += count;
    }
    if (fence() !== true) fail();
    return hash ? hash.digest('hex') : bytes;
  } finally {
    if (hash) bytes.fill(0);
  }
}

function mac(pin, domain, body) {
  const key = deriveMainCheckpointV2Key(pin.snapshot.integrityKey, pin.anchor, 'migration');
  try { return macV2(key, 'posta/owner-revision/provenance/v1/'+domain, encode(body)); }
  finally { key.fill(0); }
}

function match(bytes, expected) {
  const canonical = encode(expected);
  if (bytes.length !== canonical.length || !timingSafeEqual(bytes, canonical)) fail();
}

// Internal to the pinned loader. Reconstruct every byte from the observed
// inputs. No parser accepts a caller-declared digest, key ID or proof status.
export function assertOwnerRevisionMigrationFiles({source, target, link, seal, selection,
  verifiedHandover, finalizationBytes, assertFence},profile) {
  const handover = assertOperationalAuthorityHandoverClosed(verifiedHandover);
  const linkBytes = read(link, assertFence, false), sealBytes = read(seal, assertFence, false);
  const {checkpoint} = target.anchor;
  if (target.anchor.protocol !== (profile ? 'POSTA_INTAKE_MAIN_ANCHOR_V5' : 'POSTA_INTAKE_MAIN_ANCHOR_V4') ||
      checkpoint.migrationLinkSha256 !== sha(linkBytes) || checkpoint.migrationSealSha256 !== sha(sealBytes) ||
      handover.digest !== selection.originSha256) fail();
  // Avoid the anchor/link cycle by zeroing only the two self-references.
  const blank = '0'.repeat(64);
  const encodeAnchor = profile ? canonicalOwnerSessionAnchorBytes : canonicalMainCheckpointV2AnchorBytes;
  const core = encodeAnchor({...target.anchor,
    checkpoint:{...checkpoint, migrationLinkSha256:blank, migrationSealSha256:blank}});
  const statement = {
    protocol:profile ? 'POSTA_OWNER_SESSION_V5_LINK_V1' : 'POSTA_OWNER_REVISION_V2_LINK_V1', planSha256:selection.planSha256,
    sourceCatalogueSha256:REVISION_IDENTITY_SCHEMA_PINS.target, targetCatalogueSha256:selection.catalogueSha256,
    sourceAnchorSha256:sha(source.snapshot.anchorBytes), sourceFileSha256:read(source, assertFence, true),
    sourceHead:head(handover.payload.oldHead), targetAnchorCoreSha256:sha(core),
    targetFileSha256:read(target, assertFence, true), targetGenesis:head(handover.payload.newGenesis),
    handoverSha256:handover.digest, signerSha256:handover.signerDigest,
    finalizationSha256:sha(finalizationBytes), activationPermitted:false,
  };
  match(linkBytes, {...statement, sourceMac:mac(source,'source-link',statement),
    targetMac:mac(target,'target-link',statement)});
  const body = {protocol:profile ? 'POSTA_OWNER_SESSION_V5_SEAL_V1' : 'POSTA_OWNER_REVISION_V2_SEAL_V1', migrationLinkSha256:sha(linkBytes),
    targetGenesisRoot:checkpoint.genesisRoot, targetSchemaHash:checkpoint.schemaHash,
    targetIndexCatalogHash:checkpoint.indexCatalogHash, activationPermitted:false};
  match(sealBytes, {...body, sealMac:mac(target,'target-seal',body)});
}
