// Story 1.1.1: canonical data only. No storage, transport, fence or authority.
import { createHash, createPublicKey } from "node:crypto";
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { captureFreshnessTableAnchor } from "./freshness-table-anchor.mjs";
import { parseOperationalSpoolKeyRegistry } from "./operational-spool-key-registry.mjs";
import {
  captureOperationalSpoolKeyWitnessRequest,
  parseOperationalSpoolKeyWitness,
} from "./operational-spool-key-witness.mjs";

export const CONTINUITY_MAX_BYTES = 8 * 1024 * 1024;
export const CONTINUITY_GATES = Object.freeze({
  authorityCurrent: false,
  materialUnique: false,
  materialWritePermitted: false,
  continuity: false,
  epochFresh: false,
  admission: false,
  ack: false,
  send: false,
});
const fail = () => {
  throw new Error("continuity contract unavailable");
};
const max = (1n << 64n) - 1n;
const protocol = (name) => literal(`POSTA_SPOOL_KEY_CONTINUITY_${name}_V1`);
const literal =
  (...values) =>
  (value) => {
    if (!values.includes(value)) fail();
    return value;
  };
const nullable = (validator) => (value) =>
  value === null ? null : validator(value);
function text(value, regex) {
  if (
    typeof value !== "string" ||
    !value.isWellFormed() ||
    (regex && !regex.test(value))
  )
    fail();
  return value;
}
const id = (value) => text(value, /^[A-Za-z0-9._-]{1,128}$/);
const hash = (value) => text(value, /^[a-f0-9]{64}$/);
const uuid = (value) =>
  text(
    value,
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  );
function uint(value) {
  text(value, /^(0|[1-9][0-9]{0,19})$/);
  if (BigInt(value) > max) fail();
  return value;
}
function integer(value) {
  if (!Number.isSafeInteger(value) || value < 0 || Object.is(value, -0)) fail();
  return value;
}
function timestamp(value) {
  text(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  if (
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    fail();
  return value;
}
function exact(value, schema) {
  const captured = capturePlainData(value, Object.keys(schema));
  if (Object.keys(captured).length !== Object.keys(schema).length) fail();
  return Object.freeze(
    Object.fromEntries(
      Object.entries(schema).map(([key, validate]) => [
        key,
        validate(captured[key]),
      ]),
    ),
  );
}
function list(value, validate, min = 0, maximum = 32768) {
  if (
    !Array.isArray(value) ||
    types.isProxy(value) ||
    Object.getPrototypeOf(value) !== Array.prototype
  )
    fail();
  // Array length is a non-accessor own property; bound it before allocating
  // descriptors for every entry of an oversized array.
  const length = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (!Number.isSafeInteger(length) || length < min || length > maximum) fail();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== length + 1) fail();
  return Object.freeze(
    Array.from({ length }, (_, i) => {
      const descriptor = descriptors[String(i)];
      if (!descriptor || !Object.hasOwn(descriptor, "value")) fail();
      return validate(descriptor.value);
    }),
  );
}
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
function ordered(values, key) {
  for (let i = 1; i < values.length; i++)
    if (compare(key(values[i - 1]), key(values[i])) >= 0) fail();
  return values;
}
function base64(value) {
  text(value, /^[A-Za-z0-9_-]+$/);
  if (value.length > Math.ceil((CONTINUITY_MAX_BYTES * 4) / 3)) fail();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) fail();
  return value;
}
function signature(value) {
  base64(value);
  if (Buffer.from(value, "base64url").length !== 64) fail();
  return value;
}
function spki(value) {
  base64(value);
  const bytes = Buffer.from(value, "base64url");
  const key = createPublicKey({ key: bytes, type: "spki", format: "der" });
  if (
    key.asymmetricKeyType !== "ed25519" ||
    !key.export({ type: "spki", format: "der" }).equals(bytes)
  )
    fail();
  return value;
}
function charge(budget, bytes) {
  budget.remaining -= bytes;
  if (budget.remaining < 0) fail();
}
function chargeString(budget, value) {
  // Compute exact JSON UTF-8 size without allocating an escaped copy. Raw
  // length is a cheap lower bound, including for hostile control characters.
  if (value.length > budget.remaining) fail();
  text(value);
  let bytes = 2 + Buffer.byteLength(value);
  if (bytes > budget.remaining) fail();
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 34 || code === 92) bytes++;
    else if (code < 32) bytes += [8, 9, 10, 12, 13].includes(code) ? 1 : 5;
    if (bytes > budget.remaining) fail();
  }
  charge(budget, bytes);
  return value;
}
function canonical(
  value,
  depth = 0,
  budget = { remaining: CONTINUITY_MAX_BYTES - 1 },
) {
  if (depth > 16) fail();
  if (value === null || typeof value === "boolean") {
    charge(budget, value === null ? 4 : value ? 4 : 5);
    return value;
  }
  if (typeof value === "string") return chargeString(budget, value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0)) fail();
    charge(budget, Buffer.byteLength(JSON.stringify(value)));
    return value;
  }
  if (Array.isArray(value)) {
    charge(budget, 2);
    let count = 0;
    return list(value, (item) => {
      if (count++ > 0) charge(budget, 1);
      return canonical(item, depth + 1, budget);
    });
  }
  const data = capturePlainData(value);
  charge(budget, 2);
  let count = 0;
  return Object.fromEntries(
    Object.keys(data)
      .sort(compare)
      .map((key) => {
        if (count++ > 0) charge(budget, 1);
        chargeString(budget, key);
        charge(budget, 1);
        return [key, canonical(data[key], depth + 1, budget)];
      }),
  );
}
export function canonicalContinuityBytes(value) {
  const bytes = Buffer.from(JSON.stringify(canonical(value)) + "\n");
  if (bytes.length > CONTINUITY_MAX_BYTES) fail();
  return bytes;
}
export function continuitySha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function continuityDigest(kind, value) {
  if (
    ![
      "anchor",
      "head",
      "intent",
      "event",
      "evidence",
      "fence",
      "observation",
      "state",
      "source",
      "observation-request",
    ].includes(kind)
  )
    fail();
  return continuitySha256(
    Buffer.concat([
      Buffer.from(`posta/spool-key-continuity/${kind}/v1\n`),
      canonicalContinuityBytes(value),
    ]),
  );
}
export function captureContinuityHeadRef(value) {
  return exact(value, { revision: uint, digest: hash });
}
function checkpoint(value) {
  return exact(value, { version: uint, digest: hash });
}
export function captureContinuityInterval(value) {
  const data = exact(value, { lowerMs: integer, upperMs: integer });
  if (data.lowerMs > data.upperMs) fail();
  return data;
}
function fence(value) {
  const data = exact(value, {
    fenceDomainId: id,
    ownerInstanceId: id,
    scopeId: id,
    mode: literal("normal", "recovery"),
    predecessorScopeId: nullable(id),
  });
  if ((data.mode === "normal") !== (data.predecessorScopeId === null)) fail();
  return data;
}
function normalFence(value) {
  const data = fence(value);
  if (data.mode !== "normal") fail();
  return data;
}
const purpose = literal("payload", "dedup");
function material(value) {
  return exact(value, {
    purpose,
    keyId: id,
    epochId: id,
    materialSha256: hash,
    materialCommitment: hash,
  });
}
const materialKey = (item) =>
  `${item.purpose === "payload" ? "0" : "1"}#${item.keyId}`;
const materials = (value) => ordered(list(value, material), materialKey);
function root(value) {
  return exact(value, {
    protocol: literal("POSTA_SPOOL_KEY_ROOT_V1"),
    authorityDomainId: id,
    signerSha256: hash,
    witnessPinsSha256: hash,
    phase: literal("ACTIVE"),
  });
}
function sourceRow(value) {
  const data = capturePlainData(value),
    result = {};
  for (const [key, attribute] of Object.entries(data)) {
    const entry = capturePlainData(attribute, ["S", "N"]);
    if (Object.keys(entry).length !== 1) fail();
    Object.defineProperty(result, key, {
      value: Object.hasOwn(entry, "S")
        ? exact(entry, { S: text })
        : exact(entry, { N: uint }),
      enumerable: true,
    });
  }
  if (
    !Object.hasOwn(result.pk ?? {}, "S") ||
    !Object.hasOwn(result.sk ?? {}, "S")
  )
    fail();
  return Object.freeze(result);
}
function history(value) {
  const data = exact(value, {
    initialGlobalHead: checkpoint,
    currentGlobalHead: checkpoint,
    items: (value) => list(value, sourceRow),
  });
  if (data.initialGlobalHead.version !== "0") fail();
  ordered(data.items, (item) => `${item.pk.S}\0${item.sk.S}`);
  return data;
}
function registryBytes(value) {
  base64(value);
  parseOperationalSpoolKeyRegistry(Buffer.from(value, "base64url"));
  return value;
}
function reservationOptions(value) {
  return exact(value, {
    table: captureFreshnessTableAnchor,
    root,
    globalHead: checkpoint,
    operationId: uuid,
    registryRecords: (value) => list(value, registryBytes, 1, 4096),
    materialFingerprints: (value) =>
      list(
        value,
        (item) => exact(item, { purpose, materialSha256: hash }),
        1,
        2,
      ),
  });
}
function reservationArtifacts(value) {
  return exact(value, { reservationOptions, registryPublicKeySpki: spki });
}
function sourceArtifacts(value) {
  const kind = capturePlainData(value).kind;
  if (kind === "bootstrap")
    return exact(value, {
      kind: literal("bootstrap"),
      table: captureFreshnessTableAnchor,
      root,
      registryPublicKeySpki: spki,
      history,
    });
  return exact(value, {
    kind: literal("advance"),
    reservation: reservationArtifacts,
    history,
  });
}
function authorization(value) {
  return exact(value, {
    signature,
    administrativePublicKeySpki: spki,
    validityInterval: captureContinuityInterval,
    sourceArtifacts: nullable(reservationArtifacts),
  });
}
function witness(value) {
  const data = exact(value, {
    request: captureOperationalSpoolKeyWitnessRequest,
    responseBytes: base64,
    validityInterval: captureContinuityInterval,
  });
  parseOperationalSpoolKeyWitness(Buffer.from(data.responseBytes, "base64url"));
  return data;
}
function audit(value) {
  return exact(value, {
    payload: (value) =>
      exact(value, {
        protocol: protocol("AUDIT"),
        anchorSha256: hash,
        attemptId: uuid,
        intentDigest: hash,
        sourceCheckpoint: checkpoint,
        sourceSnapshotSha256: hash,
        sourceOperationDigest: nullable(hash),
        witnessResponseSha256: hash,
        executionFenceSha256: hash,
      }),
    signature,
  });
}
function confirmation(value) {
  return exact(value, {
    audit,
    witness,
    sourceArtifacts,
    executionFence: fence,
  });
}
function revokeEvidence(value) {
  return exact(value, {
    authorizationEvidence: authorization,
    executionFence: normalFence,
  });
}
function validity(data) {
  const duration = Date.parse(data.expiresAt) - Date.parse(data.issuedAt);
  if (duration < 1 || duration > 300000) fail();
  return data;
}
function reserve(value) {
  const data = validity(
    exact(value, {
      protocol: protocol("RESERVE"),
      attemptId: uuid,
      action: literal("bootstrap", "advance"),
      anchorSha256: hash,
      expectedHead: captureContinuityHeadRef,
      sourceOperationDigest: nullable(hash),
      sourceOperationId: nullable(uuid),
      targetCheckpoint: checkpoint,
      targetRegistrySha256: nullable(hash),
      newMaterials: (value) =>
        ordered(list(value, material, 0, 2), materialKey),
      authorizationNonce: hash,
      issuedAt: timestamp,
      expiresAt: timestamp,
      originFence: normalFence,
    }),
  );
  if (data.action === "bootstrap") {
    if (
      data.sourceOperationDigest !== null ||
      data.sourceOperationId !== null ||
      data.targetRegistrySha256 !== null ||
      data.newMaterials.length ||
      data.targetCheckpoint.version !== "0"
    )
      fail();
  } else if (
    [
      data.sourceOperationDigest,
      data.sourceOperationId,
      data.targetRegistrySha256,
    ].includes(null) ||
    !data.newMaterials.length
  )
    fail();
  return data;
}
function revoke(value) {
  return validity(
    exact(value, {
      protocol: protocol("REVOKE"),
      commandId: uuid,
      anchorSha256: hash,
      expectedHead: captureContinuityHeadRef,
      target: literal("REVOKED", "RETIRED"),
      reasonSha256: hash,
      authorizationNonce: hash,
      issuedAt: timestamp,
      expiresAt: timestamp,
      originFence: normalFence,
    }),
  );
}
function anchor(value) {
  const data = exact(value, {
    protocol: protocol("ANCHOR"),
    authorityDomainId: id,
    installationId: id,
    continuityIncarnationId: id,
    sourceTable: captureFreshnessTableAnchor,
    witness: (value) =>
      exact(value, {
        objectId: id,
        witnessId: id,
        observerKeyId: id,
        namespaceIncarnationId: id,
      }),
    configurationSha256: hash,
    releaseSha256: hash,
    initialCheckpoint: checkpoint,
    trustKeys: (value) =>
      exact(value, {
        administrativeKeySha256: hash,
        auditorKeySha256: hash,
        witnessKeySha256: hash,
        continuityKeySha256: hash,
      }),
  });
  if (
    data.initialCheckpoint.version !== "0" ||
    new Set(Object.values(data.trustKeys)).size !== 4
  )
    fail();
  return data;
}
function head(value) {
  const data = exact(value, {
    protocol: protocol("HEAD"),
    anchorSha256: hash,
    revision: uint,
    phase: literal(
      "UNPROVISIONED",
      "PENDING_BOOTSTRAP",
      "CURRENT",
      "PENDING_ADVANCE",
      "REVOKED",
      "RETIRED",
    ),
    checkpoint,
    pendingAttemptId: nullable(uuid),
    terminalDirective: nullable((value) =>
      exact(value, {
        commandId: uuid,
        target: literal("REVOKED", "RETIRED"),
        intentDigest: hash,
      }),
    ),
    activeKeys: materials,
    revokedKeys: materials,
    lastEventDigest: nullable(hash),
  });
  if (
    data.phase.startsWith("PENDING_") !== (data.pendingAttemptId !== null) ||
    (data.revision === "0") !== (data.lastEventDigest === null)
  )
    fail();
  if (
    data.revision === "0" &&
    (data.phase !== "UNPROVISIONED" ||
      data.checkpoint.version !== "0" ||
      data.terminalDirective !== null ||
      data.activeKeys.length ||
      data.revokedKeys.length)
  )
    fail();
  if (data.phase === "UNPROVISIONED" && data.revision !== "0") fail();
  if (
    ["REVOKED", "RETIRED"].includes(data.phase) &&
    (!data.terminalDirective ||
      data.terminalDirective.target !== data.phase ||
      data.activeKeys.length)
  )
    fail();
  if (data.phase === "CURRENT" && data.terminalDirective !== null) fail();
  const revokedIds = new Set(data.revokedKeys.map((key) => key.keyId)),
    revokedMaterials = new Set(
      data.revokedKeys.map((key) => key.materialSha256),
    );
  if (
    data.activeKeys.some(
      (key) =>
        revokedIds.has(key.keyId) || revokedMaterials.has(key.materialSha256),
    )
  )
    fail();
  return data;
}
function event(value) {
  const data = exact(value, {
    protocol: protocol("EVENT"),
    anchorSha256: hash,
    revision: uint,
    previousEventDigest: nullable(hash),
    kind: literal("RESERVE", "CONFIRM", "REVOKE"),
    intentDigest: hash,
    previousHead: captureContinuityHeadRef,
    targetStateSha256: hash,
    evidenceDigest: nullable(hash),
  });
  if (
    data.revision === "0" ||
    BigInt(data.revision) !== BigInt(data.previousHead.revision) + 1n ||
    (data.revision === "1") !== (data.previousEventDigest === null) ||
    (data.kind === "RESERVE") !== (data.evidenceDigest === null)
  )
    fail();
  return data;
}
const recordValidators = {
  ANCHOR: anchor,
  HEAD: head,
  INTENT: (value) =>
    exact(value, {
      protocol: protocol("INTENT_RECORD"),
      anchorSha256: hash,
      attemptId: uuid,
      intentDigest: hash,
      intent: reserve,
      authorizationEvidence: authorization,
    }),
  COMMAND: (value) =>
    exact(value, {
      protocol: protocol("COMMAND_RECORD"),
      anchorSha256: hash,
      commandId: uuid,
      intentDigest: hash,
      intent: revoke,
      evidence: revokeEvidence,
    }),
  AUTH: (value) =>
    exact(value, {
      protocol: protocol("AUTH_RECORD"),
      anchorSha256: hash,
      authorizationNonce: hash,
      ownerKind: literal("RESERVE", "REVOKE"),
      ownerId: uuid,
      intentDigest: hash,
    }),
  MATERIAL: (value) =>
    exact(value, {
      protocol: protocol("MATERIAL_RECORD"),
      anchorSha256: hash,
      attemptId: uuid,
      intentDigest: hash,
      sourceOperationDigest: hash,
      material,
    }),
  KEY: (value) =>
    exact(value, {
      protocol: protocol("KEY_RECORD"),
      anchorSha256: hash,
      attemptId: uuid,
      intentDigest: hash,
      sourceOperationDigest: hash,
      material,
    }),
  EVENT: event,
  RESULT: (value) =>
    exact(value, {
      protocol: protocol("RESULT"),
      anchorSha256: hash,
      attemptId: uuid,
      intentDigest: hash,
      checkpoint,
      confirmationRevision: uint,
      confirmationEventDigest: hash,
      evidenceDigest: hash,
      evidence: confirmation,
    }),
};
export function captureContinuityRecord(value) {
  const row = exact(value, { key: text, value: (value) => value });
  const kind = row.key.split("#")[0];
  if (!Object.hasOwn(recordValidators, kind)) fail();
  // The capture API is itself a boundary; callers need not serialize later.
  // Account for the entire value plus its final LF before validating records.
  const data = recordValidators[kind](canonical(row.value));
  const suffix = {
    INTENT: data.attemptId,
    COMMAND: data.commandId,
    AUTH: data.authorizationNonce,
    MATERIAL: data.material?.materialSha256,
    KEY: data.material && `${data.material.purpose}#${data.material.keyId}`,
    EVENT: data.revision,
    RESULT: data.attemptId,
  }[kind];
  if (row.key !== (suffix === undefined ? kind : `${kind}#${suffix}`)) fail();
  if (
    ["INTENT", "COMMAND"].includes(kind) &&
    (data.anchorSha256 !== data.intent.anchorSha256 ||
      data.intentDigest !== continuityDigest("intent", data.intent) ||
      (kind === "INTENT"
        ? data.attemptId !== data.intent.attemptId
        : data.commandId !== data.intent.commandId))
  )
    fail();
  if (
    kind === "RESULT" &&
    (data.confirmationRevision === "0" ||
      data.intentDigest !== data.evidence.audit.payload.intentDigest ||
      data.attemptId !== data.evidence.audit.payload.attemptId ||
      data.anchorSha256 !== data.evidence.audit.payload.anchorSha256 ||
      data.evidenceDigest !== continuityDigest("evidence", data.evidence))
  )
    fail();
  return Object.freeze({ key: row.key, value: data });
}
export function canonicalContinuityRecordBytes(value) {
  return canonicalContinuityBytes(captureContinuityRecord(value).value);
}
export function parseContinuityRecord(key, bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    types.isProxy(bytes) ||
    bytes.buffer instanceof SharedArrayBuffer
  )
    fail();
  const row = captureContinuityRecord({
    key,
    value: parseStrictJson(bytes, {
      maxBytes: CONTINUITY_MAX_BYTES,
      maxDepth: 16,
    }),
  });
  if (!canonicalContinuityRecordBytes(row).equals(bytes)) fail();
  return row;
}
export function captureContinuityObservationPins(value) {
  return exact(value, {
    anchorSha256: hash,
    authorityDomainId: id,
    continuityIncarnationId: id,
    continuityKeySha256: hash,
  });
}
export function captureContinuityObserveRequest(value) {
  return exact(value, {
    protocol: protocol("OBSERVE"),
    anchorSha256: hash,
    challenge: hash,
    attemptId: nullable(uuid),
  });
}
export function captureContinuityObservationPayload(value) {
  const data = exact(value, {
    protocol: protocol("OBSERVATION"),
    request: literal("observe"),
    authorityDomainId: id,
    continuityIncarnationId: id,
    anchorSha256: hash,
    challenge: hash,
    requestSha256: hash,
    attemptId: nullable(uuid),
    view: literal(
      "UNPROVISIONED",
      "PENDING",
      "CURRENT_MATCH",
      "TERMINAL",
      "UNKNOWN",
    ),
    head: nullable(captureContinuityHeadRef),
    checkpoint: nullable(checkpoint),
    attemptStatus: literal("ABSENT", "PENDING", "CONFIRMED", "UNKNOWN"),
    issuedAt: timestamp,
    expiresAt: timestamp,
  });
  const duration = Date.parse(data.expiresAt) - Date.parse(data.issuedAt);
  if (
    duration < 1 ||
    duration > 5000 ||
    (data.head === null) !== (data.checkpoint === null) ||
    (data.attemptId === null && data.attemptStatus !== "UNKNOWN") ||
    (data.head === null &&
      (data.view !== "UNKNOWN" || data.attemptStatus !== "UNKNOWN")) ||
    (data.view === "UNPROVISIONED" && data.head?.revision !== "0")
  )
    fail();
  return data;
}
export function continuityObservationSigningBytes(value) {
  return Buffer.concat([
    Buffer.from("posta/spool-key-continuity/observation/ed25519/v1\n"),
    canonicalContinuityBytes(captureContinuityObservationPayload(value)),
  ]);
}
export function canonicalContinuityObservationBytes(value) {
  const bytes = canonicalContinuityBytes(
    exact(value, { payload: captureContinuityObservationPayload, signature }),
  );
  if (bytes.length > 4096) fail();
  return bytes;
}
export function parseContinuityObservation(bytes) {
  if (
    !Buffer.isBuffer(bytes) ||
    types.isProxy(bytes) ||
    bytes.buffer instanceof SharedArrayBuffer
  )
    fail();
  const value = exact(parseStrictJson(bytes, { maxBytes: 4096, maxDepth: 8 }), {
    payload: captureContinuityObservationPayload,
    signature,
  });
  if (!canonicalContinuityObservationBytes(value).equals(bytes)) fail();
  return value;
}

// These captures only describe data. Signature/history verification belongs to
// the pure engine, and independently pinned custody belongs to its composition.
export function captureContinuityReserveIntent(value) {
  return reserve(canonical(value));
}
export function captureContinuityRevokeIntent(value) {
  return revoke(canonical(value));
}
export function captureContinuityAuthorization(value) {
  return authorization(canonical(value));
}
export function captureContinuityConfirmation(value) {
  return confirmation(canonical(value));
}
export function captureContinuityRevokeEvidence(value) {
  return revokeEvidence(canonical(value));
}
export function captureContinuitySourceArtifacts(value) {
  return sourceArtifacts(canonical(value));
}
export function captureContinuityWitnessEvidence(value) {
  return witness(canonical(value));
}
export function captureContinuityConfirmRequest(value) {
  return exact(canonical(value), {
    protocol: protocol("CONFIRM"),
    anchorSha256: hash,
    attemptId: uuid,
    intentDigest: hash,
    expectedHead: captureContinuityHeadRef,
    evidenceDigest: hash,
  });
}
export function captureContinuitySnapshot(value) {
  const data = exact(canonical(value), {
    protocol: protocol("SNAPSHOT"),
    anchor,
    head,
    records: (value) =>
      ordered(list(value, captureContinuityRecord), (row) => row.key),
    publicKeys: (value) =>
      exact(value, {
        administrativePublicKeySpki: spki,
        auditorPublicKeySpki: spki,
        witnessPublicKeySpki: spki,
        continuityPublicKeySpki: spki,
      }),
  });
  if (data.records.some((row) => row.key === "HEAD" || row.key === "ANCHOR"))
    fail();
  for (const role of ["administrative", "auditor", "witness", "continuity"]) {
    if (
      continuitySha256(
        Buffer.from(data.publicKeys[`${role}PublicKeySpki`], "base64url"),
      ) !== data.anchor.trustKeys[`${role}KeySha256`]
    )
      fail();
  }
  return data;
}
