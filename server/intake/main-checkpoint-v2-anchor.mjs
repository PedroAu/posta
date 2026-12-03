// Format-only parser for the future root-pinned V3 main anchor. Existing V1/V2
// loader parsers intentionally remain unchanged and reject this new protocol.
import { createHash } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { validOperationalOwnerEmail } from "./operational-consent-domain.mjs";

const fields = ["protocol", "installationId", "tenantId", "storeId", "generationId", "epochId", "policyVersion", "mainPath", "mainDev", "mainIno", "integrityKeySha256", "genesis", "maxRows", "maxBytes", "maxJournalEntries", "ownerEmail", "checkpoint"];
const genesisFields = ["position", "version", "commitment", "snapshot"];
const checkpointFields = ["protocol", "genesisRoot", "schemaHash", "indexCatalogHash", "migrationSealSha256", "migrationLinkSha256"];
const hash = /^[a-f0-9]{64}$/, id = /^[A-Za-z0-9._-]{1,128}$/, decimal = /^(0|[1-9][0-9]{0,19})$/;
const fail = () => { throw new Error("Anchor main V3 indisponível."); };
function exact(value, names) {
  const captured = capturePlainData(value, names);
  if (Object.keys(captured).length !== names.length) fail();
  return Object.fromEntries(names.map(name => [name, captured[name]]));
}
export function parseMainCheckpointV2Anchor(bytes) {
  try {
    const anchor = exact(parseStrictJson(bytes, { maxBytes: 16384, maxDepth: 4 }), fields);
    const genesis = exact(anchor.genesis, genesisFields), checkpoint = exact(anchor.checkpoint, checkpointFields);
    if (anchor.protocol !== "POSTA_INTAKE_MAIN_ANCHOR_V3" || checkpoint.protocol !== "POSTA_MAIN_MERKLE_V2" ||
      anchor.storeId !== "main" || anchor.mainPath !== "/var/lib/posta-intake-coordinator/main.sqlite" || !validOperationalOwnerEmail(anchor.ownerEmail) ||
      !["installationId", "tenantId", "generationId", "epochId", "policyVersion"].every(name => typeof anchor[name] === "string" && id.test(anchor[name])) ||
      !["mainDev", "mainIno"].every(name => typeof anchor[name] === "string" && decimal.test(anchor[name]) && BigInt(anchor[name]) <= (1n << 64n) - 1n) ||
      typeof anchor.integrityKeySha256 !== "string" || !hash.test(anchor.integrityKeySha256) || !["maxRows", "maxBytes", "maxJournalEntries"].every(name => Number.isSafeInteger(anchor[name]) && anchor[name] > 0) ||
      !["position", "version"].every(name => typeof genesis[name] === "string" && decimal.test(genesis[name]) && BigInt(genesis[name]) <= (1n << 64n) - 1n) ||
      !["commitment", "snapshot"].every(name => typeof genesis[name] === "string" && hash.test(genesis[name])) ||
      !checkpointFields.slice(1).every(name => typeof checkpoint[name] === "string" && hash.test(checkpoint[name])) ||
      genesis.snapshot !== checkpoint.genesisRoot) fail();
    return Object.freeze({ ...anchor, genesis: Object.freeze(genesis), checkpoint: Object.freeze(checkpoint) });
  } catch { fail(); }
}
export function parseMainCheckpointV4Anchor(bytes) {
  try {
    const anchor=exact(parseStrictJson(bytes,{maxBytes:16384,maxDepth:4}),[...fields,'authFingerprintKeyId','authFingerprintKeySha256']);
    if(anchor.protocol!=='POSTA_INTAKE_MAIN_ANCHOR_V4'||typeof anchor.authFingerprintKeyId!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(anchor.authFingerprintKeyId)||typeof anchor.authFingerprintKeySha256!=='string'||!hash.test(anchor.authFingerprintKeySha256))fail();
    const legacy=Object.fromEntries(fields.map(name=>[name,name==='protocol'?'POSTA_INTAKE_MAIN_ANCHOR_V3':anchor[name]]));
    const checked=parseMainCheckpointV2Anchor(Buffer.from(JSON.stringify(legacy)));
    return Object.freeze({...checked,protocol:anchor.protocol,authFingerprintKeyId:anchor.authFingerprintKeyId,authFingerprintKeySha256:anchor.authFingerprintKeySha256});
  }catch{fail();}
}
export function parseMainCheckpointAnchor(bytes) {
  return parseStrictJson(bytes,{maxBytes:16384,maxDepth:4}).protocol==='POSTA_INTAKE_MAIN_ANCHOR_V4'?parseMainCheckpointV4Anchor(bytes):parseMainCheckpointV2Anchor(bytes);
}
export function canonicalMainCheckpointV2AnchorBytes(anchor) {
  const parsed = parseMainCheckpointAnchor(Buffer.from(JSON.stringify(anchor)));
  return Buffer.from(`${JSON.stringify(parsed)}\n`);
}
export function assertMainCheckpointV2AnchorBinding(anchor, { mainDev, mainIno, integrityKey }) {
  const checked = parseMainCheckpointAnchor(canonicalMainCheckpointV2AnchorBytes(anchor));
  if (!(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32 || checked.mainDev !== String(mainDev) || checked.mainIno !== String(mainIno) ||
    checked.integrityKeySha256 !== createHash("sha256").update(integrityKey).digest("hex")) fail();
  return true;
}
