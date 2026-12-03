// Deterministic plans over a supplied snapshot. No I/O, clock, random values,
// SQL, transport, custody assertion or writable capability is created here.
import { createPublicKey, verify } from "node:crypto";
import {
  CONTINUITY_GATES,
  canonicalContinuityBytes as C,
  continuityDigest as H,
  continuitySha256 as sha,
  captureContinuityRecord,
  captureContinuitySnapshot,
  captureContinuityReserveIntent,
  captureContinuityRevokeIntent,
  captureContinuityAuthorization,
  captureContinuityConfirmation,
  captureContinuityRevokeEvidence,
  captureContinuityConfirmRequest,
  captureContinuityObserveRequest,
  captureContinuitySourceArtifacts,
  captureContinuityWitnessEvidence,
} from "./spool-key-continuity-contract.mjs";
import { buildOperationalSpoolKeyReservation } from "./operational-spool-key-reservation.mjs";
import { reconcileOperationalSpoolKeyReservation } from "./operational-spool-key-reconciliation.mjs";
import { inspectOperationalSpoolKeyIndex } from "./operational-spool-key-index-audit.mjs";
import { parseOperationalSpoolKeyRegistry } from "./operational-spool-key-registry.mjs";
import {
  operationalSpoolKeyWitnessPinsBytes,
  parseOperationalSpoolKeyWitness,
  operationalSpoolKeyWitnessSigningBytes,
} from "./operational-spool-key-witness.mjs";

class Rejection extends Error {
  constructor(classification) {
    super("continuity ledger unavailable");
    this.classification = classification;
  }
}
const reject = (classification = "INVALID") => {
  throw new Rejection(classification);
};
const equal = (a, b) => C(a).equals(C(b));
const ref = (head) => ({ revision: head.revision, digest: H("head", head) });
const keyCompare = (a, b) =>
  Buffer.compare(Buffer.from(a.key), Buffer.from(b.key));
const materialCompare = (a, b) =>
  Buffer.compare(
    Buffer.from(`${a.purpose === "payload" ? "0" : "1"}#${a.keyId}`),
    Buffer.from(`${b.purpose === "payload" ? "0" : "1"}#${b.keyId}`),
  );
const publicKey = (value) =>
  createPublicKey({
    key: Buffer.from(value, "base64url"),
    format: "der",
    type: "spki",
  });
function freeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function outcome(classification, plan = null, operationId = null) {
  return freeze({
    classification,
    plan,
    diagnostics: { code: classification, operationId },
    gates: CONTINUITY_GATES,
  });
}
function signed(context, role, prefix, value, signature) {
  if (
    !verify(
      null,
      Buffer.concat([Buffer.from(prefix), C(value)]),
      context.keys[role],
      Buffer.from(signature, "base64url"),
    )
  )
    reject();
}
function genesis(anchor) {
  return {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_HEAD_V1",
    anchorSha256: H("anchor", anchor),
    revision: "0",
    phase: "UNPROVISIONED",
    checkpoint: anchor.initialCheckpoint,
    pendingAttemptId: null,
    terminalDirective: null,
    activeKeys: [],
    revokedKeys: [],
    lastEventDigest: null,
  };
}
function sourcePins(context) {
  const a = context.anchor;
  return {
    authorityDomainId: a.authorityDomainId,
    objectId: a.witness.objectId,
    witnessId: a.witness.witnessId,
    observerKeyId: a.witness.observerKeyId,
    signingKeySha256: a.trustKeys.witnessKeySha256,
  };
}
function sourceIdentity(context, table, root, spki) {
  if (
    !equal(table, context.anchor.sourceTable) ||
    root.authorityDomainId !== context.anchor.authorityDomainId ||
    spki !== context.publicKeys.administrativePublicKeySpki ||
    root.signerSha256 !== context.anchor.trustKeys.administrativeKeySha256 ||
    root.witnessPinsSha256 !==
      sha(operationalSpoolKeyWitnessPinsBytes(sourcePins(context)))
  )
    reject();
}
function sourceReservation(context, artifacts) {
  const raw = artifacts.reservationOptions;
  sourceIdentity(context, raw.table, raw.root, artifacts.registryPublicKeySpki);
  const options = {
    ...raw,
    registryRecords: raw.registryRecords.map((bytes) =>
      Buffer.from(bytes, "base64url"),
    ),
    administrativePublicKey: context.keys.administrative,
  };
  const built = buildOperationalSpoolKeyReservation(options);
  const payload = parseOperationalSpoolKeyRegistry(
    options.registryRecords.at(-1),
  ).payload;
  if (
    payload.installationId !== context.anchor.installationId ||
    payload.authorityDomainId !== context.anchor.authorityDomainId
  )
    reject();
  const materials = built.expectedItems
    .filter((row) => row.sk.S.startsWith("MATERIAL#"))
    .map((row) => ({
      purpose: row.purpose.S,
      keyId: row.key_id.S,
      epochId: row.key_epoch_id.S,
      materialSha256: row.material_sha256.S,
      materialCommitment: row.material_commitment.S,
    }));
  return { options, built, payload, materials };
}
function authorize(context, intent, evidence) {
  if (
    intent.anchorSha256 !== context.anchorSha256 ||
    evidence.administrativePublicKeySpki !==
      context.publicKeys.administrativePublicKeySpki
  )
    reject();
  signed(
    context,
    "administrative",
    "posta/spool-key-continuity/authorize/v1\n",
    intent,
    evidence.signature,
  );
  const { lowerMs, upperMs } = evidence.validityInterval;
  if (
    Date.parse(intent.issuedAt) > lowerMs ||
    upperMs >= Date.parse(intent.expiresAt)
  )
    reject();
  if (intent.action === "advance") {
    if (!evidence.sourceArtifacts) reject();
    const source = sourceReservation(context, evidence.sourceArtifacts);
    if (
      intent.sourceOperationId !== source.options.operationId ||
      intent.sourceOperationDigest !== source.built.operationDigest ||
      !equal(intent.targetCheckpoint, source.built.nextGlobalHead) ||
      intent.targetRegistrySha256 !== source.built.registryDigest ||
      !equal(intent.newMaterials, source.materials)
    )
      reject();
    return source;
  }
  if (evidence.sourceArtifacts !== null) reject();
  return null;
}
function witnessEvidence(context, raw, wanted) {
  const evidence = captureContinuityWitnessEvidence(raw);
  const pins = sourcePins(context),
    request = evidence.request;
  for (const field of [
    "authorityDomainId",
    "objectId",
    "witnessId",
    "observerKeyId",
  ])
    if (request[field] !== pins[field]) reject();
  const bytes = Buffer.from(evidence.responseBytes, "base64url"),
    response = parseOperationalSpoolKeyWitness(bytes),
    observed = response.observation;
  if (
    Object.keys(request).some((field) => request[field] !== observed[field]) ||
    !equal(observed.head, wanted) ||
    Date.parse(observed.issuedAt) > evidence.validityInterval.lowerMs ||
    Date.parse(observed.expiresAt) <= evidence.validityInterval.upperMs ||
    !verify(
      null,
      operationalSpoolKeyWitnessSigningBytes(observed),
      context.keys.witness,
      Buffer.from(response.signature, "base64url"),
    )
  )
    reject();
  // This authenticates recorded evidence. Only the wrapper can own a live
  // begin/finish handle and enforce its monotonic deadline.
  return sha(bytes);
}
function inspectSource(context, artifacts, intent, allowLater = false) {
  if (
    !equal(
      artifacts.history.initialGlobalHead,
      context.anchor.initialCheckpoint,
    )
  )
    reject();
  if (
    !allowLater &&
    !equal(artifacts.history.currentGlobalHead, intent.targetCheckpoint)
  )
    reject();
  if (intent.action === "bootstrap") {
    if (
      artifacts.kind !== "bootstrap" ||
      !equal(intent.targetCheckpoint, context.anchor.initialCheckpoint)
    )
      reject();
    sourceIdentity(
      context,
      artifacts.table,
      artifacts.root,
      artifacts.registryPublicKeySpki,
    );
    if (
      !inspectOperationalSpoolKeyIndex({
        table: artifacts.table,
        root: artifacts.root,
        administrativePublicKey: context.keys.administrative,
        ...artifacts.history,
      }).indexMatchesHistory
    )
      reject();
    return null;
  }
  if (artifacts.kind !== "advance") reject();
  const source = sourceReservation(context, artifacts.reservation);
  if (
    source.built.operationDigest !== intent.sourceOperationDigest ||
    source.options.operationId !== intent.sourceOperationId ||
    source.built.registryDigest !== intent.targetRegistrySha256 ||
    !equal(source.built.nextGlobalHead, intent.targetCheckpoint) ||
    !equal(source.materials, intent.newMaterials)
  )
    reject();
  const inspected = reconcileOperationalSpoolKeyReservation(
    source.options,
    artifacts.history,
  );
  if (!inspected.reservationObserved || !inspected.historicalInclusion)
    reject();
  return source;
}
function executionFence(intent, execution) {
  const original = intent.originFence;
  if (execution.mode === "normal") {
    if (!equal(original, execution)) reject();
  } else if (
    execution.fenceDomainId !== original.fenceDomainId ||
    execution.ownerInstanceId === original.ownerInstanceId ||
    execution.scopeId === original.scopeId ||
    execution.predecessorScopeId !== original.scopeId
  )
    reject();
}
function confirmEvidence(context, intent, evidence) {
  const audit = evidence.audit.payload;
  if (
    audit.anchorSha256 !== context.anchorSha256 ||
    audit.attemptId !== intent.attemptId ||
    audit.intentDigest !== H("intent", intent) ||
    audit.sourceOperationDigest !== intent.sourceOperationDigest ||
    !equal(audit.sourceCheckpoint, intent.targetCheckpoint) ||
    audit.sourceSnapshotSha256 !== H("source", evidence.sourceArtifacts) ||
    audit.executionFenceSha256 !== H("fence", evidence.executionFence)
  )
    reject();
  signed(
    context,
    "auditor",
    "posta/spool-key-continuity/audit/v1\n",
    audit,
    evidence.audit.signature,
  );
  executionFence(intent, evidence.executionFence);
  const source = inspectSource(context, evidence.sourceArtifacts, intent);
  if (
    audit.witnessResponseSha256 !==
    witnessEvidence(context, evidence.witness, intent.targetCheckpoint)
  )
    reject();
  return source;
}
function emit(context, kind, intentDigest, evidenceDigest, changed, inserted) {
  const previous = context.head,
    revision = String(BigInt(previous.revision) + 1n);
  if (BigInt(revision) > (1n << 64n) - 1n) reject("BLOCKED");
  const state = { ...previous, ...changed, revision };
  const { lastEventDigest: _previousDigest, ...body } = state;
  const event = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_EVENT_V1",
    anchorSha256: context.anchorSha256,
    revision,
    previousEventDigest: previous.lastEventDigest,
    kind,
    intentDigest,
    previousHead: ref(previous),
    targetStateSha256: H("state", body),
    evidenceDigest,
  };
  const nextHead = { ...state, lastEventDigest: H("event", event) };
  const rows = [...inserted, { key: `EVENT#${revision}`, value: event }]
    .map(captureContinuityRecord)
    .sort(keyCompare);
  captureContinuityRecord({ key: "HEAD", value: nextHead });
  if (
    new Set(rows.map((row) => row.key)).size !== rows.length ||
    rows.some((row) => context.records.has(row.key))
  )
    reject("CONFLICT");
  return {
    expectedHead: ref(previous),
    assertAbsent: rows.map((row) => row.key),
    insertRecords: rows,
    nextHead,
  };
}
function reserveTransition(context, intent, evidence) {
  const source = authorize(context, intent, evidence);
  if (!equal(intent.expectedHead, ref(context.head))) reject("CONFLICT");
  if (
    context.head.terminalDirective ||
    context.head.phase !==
      (intent.action === "bootstrap" ? "UNPROVISIONED" : "CURRENT")
  )
    reject("BLOCKED");
  if (
    source
      ? !equal(source.options.globalHead, context.head.checkpoint)
      : !equal(intent.targetCheckpoint, context.anchor.initialCheckpoint)
  )
    reject();
  const digest = H("intent", intent),
    a = context.anchorSha256;
  const inserts = [
    {
      key: `INTENT#${intent.attemptId}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_INTENT_RECORD_V1",
        anchorSha256: a,
        attemptId: intent.attemptId,
        intentDigest: digest,
        intent,
        authorizationEvidence: evidence,
      },
    },
    {
      key: `AUTH#${intent.authorizationNonce}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUTH_RECORD_V1",
        anchorSha256: a,
        authorizationNonce: intent.authorizationNonce,
        ownerKind: "RESERVE",
        ownerId: intent.attemptId,
        intentDigest: digest,
      },
    },
  ];
  for (const material of intent.newMaterials)
    for (const kind of ["MATERIAL", "KEY"])
      inserts.push({
        key:
          kind === "MATERIAL"
            ? `MATERIAL#${material.materialSha256}`
            : `KEY#${material.purpose}#${material.keyId}`,
        value: {
          protocol: `POSTA_SPOOL_KEY_CONTINUITY_${kind}_RECORD_V1`,
          anchorSha256: a,
          attemptId: intent.attemptId,
          intentDigest: digest,
          sourceOperationDigest: intent.sourceOperationDigest,
          material,
        },
      });
  return emit(
    context,
    "RESERVE",
    digest,
    null,
    {
      phase:
        intent.action === "bootstrap" ? "PENDING_BOOTSTRAP" : "PENDING_ADVANCE",
      pendingAttemptId: intent.attemptId,
    },
    inserts,
  );
}
function revokeTransition(context, intent, evidence) {
  authorize(context, intent, evidence.authorizationEvidence);
  if (!equal(evidence.executionFence, intent.originFence)) reject();
  if (!equal(intent.expectedHead, ref(context.head))) reject("CONFLICT");
  if (
    context.head.terminalDirective ||
    ["REVOKED", "RETIRED"].includes(context.head.phase)
  )
    reject("BLOCKED");
  const digest = H("intent", intent),
    pending = context.head.phase.startsWith("PENDING_");
  const changed = {
    terminalDirective: {
      commandId: intent.commandId,
      target: intent.target,
      intentDigest: digest,
    },
    ...(pending
      ? {}
      : {
          phase: intent.target,
          activeKeys: [],
          revokedKeys: [
            ...context.head.revokedKeys,
            ...context.head.activeKeys,
          ].sort(materialCompare),
        }),
  };
  return emit(context, "REVOKE", digest, H("evidence", evidence), changed, [
    {
      key: `COMMAND#${intent.commandId}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_COMMAND_RECORD_V1",
        anchorSha256: context.anchorSha256,
        commandId: intent.commandId,
        intentDigest: digest,
        intent,
        evidence,
      },
    },
    {
      key: `AUTH#${intent.authorizationNonce}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUTH_RECORD_V1",
        anchorSha256: context.anchorSha256,
        authorizationNonce: intent.authorizationNonce,
        ownerKind: "REVOKE",
        ownerId: intent.commandId,
        intentDigest: digest,
      },
    },
  ]);
}
function confirmTransition(context, request, evidence) {
  if (
    request.anchorSha256 !== context.anchorSha256 ||
    !equal(request.expectedHead, ref(context.head))
  )
    reject("CONFLICT");
  if (
    !context.head.phase.startsWith("PENDING_") ||
    context.head.pendingAttemptId !== request.attemptId
  )
    reject("BLOCKED");
  const record = context.records.get(`INTENT#${request.attemptId}`),
    intent = record?.value.intent;
  if (
    !intent ||
    record.value.intentDigest !== request.intentDigest ||
    request.evidenceDigest !== H("evidence", evidence)
  )
    reject();
  const source = confirmEvidence(context, intent, evidence);
  let activeKeys = [...context.head.activeKeys],
    revokedKeys = [...context.head.revokedKeys];
  if (source) {
    const revokedIds = new Set(revokedKeys.map((key) => key.keyId)),
      revokedMaterials = new Set(revokedKeys.map((key) => key.materialSha256));
    activeKeys = source.payload.entries
      .map((entry) => {
        const row = context.records.get(
          `KEY#${entry.purpose}#${entry.keyId}`,
        )?.value;
        if (
          !row ||
          row.material.epochId !== entry.epochId ||
          row.material.materialCommitment !== entry.materialCommitment ||
          revokedIds.has(entry.keyId) ||
          revokedMaterials.has(row.material.materialSha256)
        )
          reject();
        return row.material;
      })
      .sort(materialCompare);
    const activeMaterialBytes = new Set(
      activeKeys.map((key) => C(key).toString()),
    );
    revokedKeys.push(
      ...context.head.activeKeys.filter(
        (old) => !activeMaterialBytes.has(C(old).toString()),
      ),
    );
  }
  const terminal = context.head.terminalDirective?.target;
  if (terminal) {
    revokedKeys.push(...activeKeys);
    activeKeys = [];
  }
  revokedKeys.sort(materialCompare);
  const plan = emit(
    context,
    "CONFIRM",
    request.intentDigest,
    request.evidenceDigest,
    {
      phase: terminal ?? "CURRENT",
      checkpoint: intent.targetCheckpoint,
      pendingAttemptId: null,
      activeKeys,
      revokedKeys,
    },
    [],
  );
  const result = captureContinuityRecord({
    key: `RESULT#${request.attemptId}`,
    value: {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_RESULT_V1",
      anchorSha256: context.anchorSha256,
      attemptId: request.attemptId,
      intentDigest: request.intentDigest,
      checkpoint: intent.targetCheckpoint,
      confirmationRevision: plan.nextHead.revision,
      confirmationEventDigest: plan.nextHead.lastEventDigest,
      evidenceDigest: request.evidenceDigest,
      evidence,
    },
  });
  if (context.records.has(result.key)) reject("CONFLICT");
  plan.insertRecords.push(result);
  plan.insertRecords.sort(keyCompare);
  plan.assertAbsent = plan.insertRecords.map((row) => row.key);
  return plan;
}
// Only new writable plans need capacity admission. Historical reconstruction
// must not reinterpret an already valid snapshot using this conservative bound.
function projectedSnapshot(context, plan) {
  return {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_SNAPSHOT_V1",
    anchor: context.anchor,
    publicKeys: context.publicKeys,
    head: plan.nextHead,
    records: [...context.records.values(), ...plan.insertRecords].sort(
      keyCompare,
    ),
  };
}
function completionSource(context, record) {
  const intent = record.intent;
  if (intent.action === "bootstrap") {
    const root = {
        protocol: "POSTA_SPOOL_KEY_ROOT_V1",
        authorityDomainId: context.anchor.authorityDomainId,
        signerSha256: context.anchor.trustKeys.administrativeKeySha256,
        witnessPinsSha256: sha(
          operationalSpoolKeyWitnessPinsBytes(sourcePins(context)),
        ),
        phase: "ACTIVE",
      },
      prefix = `SPOOLKEYGLOBAL#${root.authorityDomainId}`;
    return {
      kind: "bootstrap",
      table: context.anchor.sourceTable,
      root,
      registryPublicKeySpki: context.publicKeys.administrativePublicKeySpki,
      history: {
        initialGlobalHead: context.anchor.initialCheckpoint,
        currentGlobalHead: intent.targetCheckpoint,
        items: [
          {
            pk: { S: prefix },
            sk: { S: "HEAD" },
            protocol: { N: "1" },
            authority_domain_id: { S: root.authorityDomainId },
            version: { N: "0" },
            digest: { S: intent.targetCheckpoint.digest },
          },
          {
            pk: { S: prefix },
            sk: { S: "ROOT" },
            protocol: { S: root.protocol },
            authority_domain_id: { S: root.authorityDomainId },
            signer_sha256: { S: root.signerSha256 },
            witness_pins_sha256: { S: root.witnessPinsSha256 },
            phase: { S: "ACTIVE" },
          },
        ],
      },
    };
  }
  const previous = [...context.records.values()]
    .filter((row) => row.key.startsWith("RESULT#"))
    .sort((a, b) =>
      BigInt(a.value.confirmationRevision) >
      BigInt(b.value.confirmationRevision)
        ? -1
        : 1,
    )[0]?.value;
  if (!previous || !equal(previous.checkpoint, context.head.checkpoint))
    reject("BLOCKED");
  const reservation = record.authorizationEvidence.sourceArtifacts;
  const source = sourceReservation(context, reservation);
  const rows = new Map(
    previous.evidence.sourceArtifacts.history.items.map((row) => [
      `${row.pk.S}\0${row.sk.S}`,
      row,
    ]),
  );
  for (const row of source.built.expectedItems)
    rows.set(`${row.pk.S}\0${row.sk.S}`, row);
  return {
    kind: "advance",
    reservation,
    history: {
      initialGlobalHead: context.anchor.initialCheckpoint,
      currentGlobalHead: intent.targetCheckpoint,
      items: [...rows.values()].sort((a, b) =>
        Buffer.compare(
          Buffer.from(`${a.pk.S}\0${a.sk.S}`),
          Buffer.from(`${b.pk.S}\0${b.sk.S}`),
        ),
      ),
    },
  };
}
function assertCompletionCapacity(context, projected) {
  const record = projected.records.find(
    (row) => row.key === `INTENT#${projected.head.pendingAttemptId}`,
  )?.value;
  if (!record) reject("BLOCKED");
  const intent = record.intent,
    hash = "0".repeat(64),
    maxRevision = "18446744073709551615";
  if (BigInt(projected.head.revision) >= BigInt(maxRevision)) reject("BLOCKED");
  const sourceArtifacts = completionSource(context, record);
  // This unsigned, never-returned template is ONLY a byte/count upper bound.
  // It uses schema maxima for unknown signatures, intervals, recovery IDs and
  // the 4096-byte source witness wire, including its base64url expansion.
  const evidence = {
    audit: {
      payload: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUDIT_V1",
        anchorSha256: context.anchorSha256,
        attemptId: intent.attemptId,
        intentDigest: record.intentDigest,
        sourceCheckpoint: intent.targetCheckpoint,
        sourceSnapshotSha256: hash,
        sourceOperationDigest: intent.sourceOperationDigest,
        witnessResponseSha256: hash,
        executionFenceSha256: hash,
      },
      signature: "A".repeat(86),
    },
    witness: {
      request: {
        protocol: "POSTA_SPOOL_KEY_WITNESS_V1",
        ...Object.fromEntries(
          ["authorityDomainId", "objectId", "witnessId", "observerKeyId"].map(
            (key) => [key, sourcePins(context)[key]],
          ),
        ),
        challenge: hash,
        request: "observe",
      },
      responseBytes: "A".repeat(Math.ceil((4096 * 4) / 3)),
      validityInterval: {
        lowerMs: Number.MAX_SAFE_INTEGER,
        upperMs: Number.MAX_SAFE_INTEGER,
      },
    },
    sourceArtifacts,
    executionFence: {
      fenceDomainId: intent.originFence.fenceDomainId,
      ownerInstanceId: "x".repeat(128),
      scopeId: "x".repeat(128),
      mode: "recovery",
      predecessorScopeId: "x".repeat(128),
    },
  };
  const event = {
    key: `EVENT#${maxRevision}`,
    value: {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_EVENT_V1",
      anchorSha256: context.anchorSha256,
      revision: maxRevision,
      previousEventDigest: hash,
      kind: "CONFIRM",
      intentDigest: record.intentDigest,
      previousHead: { revision: maxRevision, digest: hash },
      targetStateSha256: hash,
      evidenceDigest: hash,
    },
  };
  const result = {
    key: `RESULT#${intent.attemptId}`,
    value: {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_RESULT_V1",
      anchorSha256: context.anchorSha256,
      attemptId: intent.attemptId,
      intentDigest: record.intentDigest,
      checkpoint: intent.targetCheckpoint,
      confirmationRevision: maxRevision,
      confirmationEventDigest: hash,
      evidenceDigest: hash,
      evidence,
    },
  };
  // Every existing or newly reserved material can appear at most once across
  // the two key lists. Putting all in one list has at least as many commas.
  const head = {
    ...projected.head,
    revision: maxRevision,
    phase: "REVOKED",
    checkpoint: intent.targetCheckpoint,
    pendingAttemptId: null,
    lastEventDigest: hash,
    activeKeys: [],
    revokedKeys: [
      ...projected.head.revokedKeys,
      ...projected.head.activeKeys,
      ...intent.newMaterials,
    ],
  };
  C({ ...projected, head, records: [...projected.records, event, result] });
}
function checkedPlan(context, plan) {
  try {
    const projected = captureContinuitySnapshot(
      projectedSnapshot(context, plan),
    );
    if (projected.head.phase.startsWith("PENDING_"))
      assertCompletionCapacity(context, projected);
  } catch {
    reject("BLOCKED");
  }
  return plan;
}
function applyReconstruction(context, plan) {
  for (const row of plan.insertRecords) context.records.set(row.key, row);
  context.head = plan.nextHead;
}
function inspect(raw) {
  const snapshot = captureContinuitySnapshot(raw),
    anchorSha256 = H("anchor", snapshot.anchor);
  if (
    snapshot.head.anchorSha256 !== anchorSha256 ||
    snapshot.records.some((row) => row.value.anchorSha256 !== anchorSha256)
  )
    reject();
  const context = {
    anchor: snapshot.anchor,
    anchorSha256,
    publicKeys: snapshot.publicKeys,
    keys: Object.fromEntries(
      ["administrative", "auditor", "witness", "continuity"].map((role) => [
        role,
        publicKey(snapshot.publicKeys[`${role}PublicKeySpki`]),
      ]),
    ),
    head: genesis(snapshot.anchor),
    records: new Map(),
  };
  const events = snapshot.records
    .filter((row) => row.key.startsWith("EVENT#"))
    .sort((a, b) =>
      BigInt(a.value.revision) < BigInt(b.value.revision) ? -1 : 1,
    );
  const intents = new Map(),
    commands = new Map(),
    results = new Map();
  for (const row of snapshot.records) {
    if (row.key.startsWith("INTENT#")) {
      if (intents.has(row.value.intentDigest)) reject();
      intents.set(row.value.intentDigest, row.value);
    }
    if (row.key.startsWith("COMMAND#")) {
      if (commands.has(row.value.intentDigest)) reject();
      commands.set(row.value.intentDigest, row.value);
    }
    if (row.key.startsWith("RESULT#")) {
      if (results.has(row.value.confirmationRevision)) reject();
      results.set(row.value.confirmationRevision, row.value);
    }
  }
  for (const row of events) {
    const event = row.value;
    let plan;
    if (event.kind === "RESERVE") {
      const intent = intents.get(event.intentDigest);
      if (!intent) reject();
      plan = reserveTransition(
        context,
        intent.intent,
        intent.authorizationEvidence,
      );
    } else if (event.kind === "REVOKE") {
      const command = commands.get(event.intentDigest);
      if (!command) reject();
      plan = revokeTransition(context, command.intent, command.evidence);
    } else {
      const result = results.get(event.revision);
      if (!result) reject();
      plan = confirmTransition(
        context,
        {
          protocol: "POSTA_SPOOL_KEY_CONTINUITY_CONFIRM_V1",
          anchorSha256,
          attemptId: result.attemptId,
          intentDigest: result.intentDigest,
          expectedHead: ref(context.head),
          evidenceDigest: result.evidenceDigest,
        },
        result.evidence,
      );
    }
    if (
      !equal(
        plan.insertRecords.find((item) => item.key.startsWith("EVENT#")),
        row,
      )
    )
      reject();
    applyReconstruction(context, plan);
  }
  if (
    !equal(context.head, snapshot.head) ||
    context.records.size !== snapshot.records.length ||
    snapshot.records.some(
      (row) =>
        !context.records.has(row.key) ||
        !equal(row, context.records.get(row.key)),
    )
  )
    reject();
  return context;
}
export function inspectContinuitySnapshot(snapshot) {
  try {
    const context = inspect(snapshot);
    return freeze({
      ledgerReconstructed: true,
      anchorSha256: context.anchorSha256,
      head: ref(context.head),
      checkpoint: context.head.checkpoint,
      gates: CONTINUITY_GATES,
    });
  } catch {
    return freeze({
      ledgerReconstructed: false,
      anchorSha256: null,
      head: null,
      checkpoint: null,
      gates: CONTINUITY_GATES,
    });
  }
}
function planner(work) {
  try {
    return work();
  } catch (error) {
    return outcome(
      error instanceof Rejection ? error.classification : "INVALID",
    );
  }
}
export function planReserve(snapshot, rawIntent, rawEvidence) {
  return planner(() => {
    const context = inspect(snapshot),
      intent = captureContinuityReserveIntent(rawIntent),
      evidence = captureContinuityAuthorization(rawEvidence);
    const previous = context.records.get(`INTENT#${intent.attemptId}`);
    if (previous) {
      if (!equal(previous.value.intent, intent))
        return outcome("CONFLICT", null, intent.attemptId);
      signed(
        context,
        "administrative",
        "posta/spool-key-continuity/authorize/v1\n",
        intent,
        evidence.signature,
      );
      if (
        evidence.administrativePublicKeySpki !==
        context.publicKeys.administrativePublicKeySpki
      )
        reject();
      return outcome("EXACT_REPLAY", null, intent.attemptId);
    }
    return outcome(
      "PLAN",
      checkedPlan(context, reserveTransition(context, intent, evidence)),
      intent.attemptId,
    );
  });
}
export function planRevoke(snapshot, rawIntent, rawEvidence) {
  return planner(() => {
    const context = inspect(snapshot),
      intent = captureContinuityRevokeIntent(rawIntent),
      evidence = captureContinuityRevokeEvidence(rawEvidence);
    const previous = context.records.get(`COMMAND#${intent.commandId}`);
    if (previous) {
      if (!equal(previous.value.intent, intent))
        return outcome("CONFLICT", null, intent.commandId);
      signed(
        context,
        "administrative",
        "posta/spool-key-continuity/authorize/v1\n",
        intent,
        evidence.authorizationEvidence.signature,
      );
      if (
        evidence.authorizationEvidence.administrativePublicKeySpki !==
        context.publicKeys.administrativePublicKeySpki
      )
        reject();
      return outcome("EXACT_REPLAY", null, intent.commandId);
    }
    return outcome(
      "PLAN",
      checkedPlan(context, revokeTransition(context, intent, evidence)),
      intent.commandId,
    );
  });
}
export function planConfirm(snapshot, rawRequest, rawEvidence) {
  return planner(() => {
    const context = inspect(snapshot),
      request = captureContinuityConfirmRequest(rawRequest),
      evidence = captureContinuityConfirmation(rawEvidence);
    if (
      request.anchorSha256 !== context.anchorSha256 ||
      request.evidenceDigest !== H("evidence", evidence)
    )
      reject();
    const previous = context.records.get(`RESULT#${request.attemptId}`);
    if (previous) {
      if (previous.value.intentDigest !== request.intentDigest)
        return outcome("CONFLICT", null, request.attemptId);
      confirmEvidence(
        context,
        context.records.get(`INTENT#${request.attemptId}`).value.intent,
        evidence,
      );
      return outcome("EXACT_REPLAY", null, request.attemptId);
    }
    return outcome(
      "PLAN",
      checkedPlan(context, confirmTransition(context, request, evidence)),
      request.attemptId,
    );
  });
}
export function classifyObservation(
  snapshot,
  rawRequest,
  rawSource,
  rawWitness,
) {
  let request;
  try {
    request = captureContinuityObserveRequest(rawRequest);
  } catch {
    return freeze({
      view: "UNKNOWN",
      head: null,
      checkpoint: null,
      attemptId: null,
      attemptStatus: "UNKNOWN",
      gates: CONTINUITY_GATES,
    });
  }
  let context;
  try {
    context = inspect(snapshot);
    if (request.anchorSha256 !== context.anchorSha256) reject();
  } catch {
    return freeze({
      view: "UNKNOWN",
      head: null,
      checkpoint: null,
      attemptId: request.attemptId,
      attemptStatus: "UNKNOWN",
      gates: CONTINUITY_GATES,
    });
  }
  const attemptStatus =
    request.attemptId === null
      ? "UNKNOWN"
      : context.records.has(`RESULT#${request.attemptId}`)
        ? "CONFIRMED"
        : context.records.has(`INTENT#${request.attemptId}`)
          ? "PENDING"
          : "ABSENT";
  let view =
    context.head.phase === "UNPROVISIONED"
      ? "UNPROVISIONED"
      : context.head.phase.startsWith("PENDING_")
        ? "PENDING"
        : context.head.phase === "CURRENT"
          ? "UNKNOWN"
          : "TERMINAL";
  if (
    context.head.phase === "CURRENT" &&
    rawSource !== null &&
    rawWitness !== null
  ) {
    try {
      const source = captureContinuitySourceArtifacts(rawSource),
        witness = captureContinuityWitnessEvidence(rawWitness);
      const last = [...context.records.values()]
        .filter((row) => row.key.startsWith("RESULT#"))
        .sort((a, b) =>
          BigInt(a.value.confirmationRevision) >
          BigInt(b.value.confirmationRevision)
            ? -1
            : 1,
        )[0];
      if (!last) reject();
      const intent = context.records.get(`INTENT#${last.value.attemptId}`).value
        .intent;
      inspectSource(context, source, intent);
      witnessEvidence(context, witness, context.head.checkpoint);
      view = "CURRENT_MATCH";
    } catch {
      /* A coherent ledger cannot substitute for unavailable origins. */
    }
  }
  return freeze({
    view,
    head: ref(context.head),
    checkpoint: context.head.checkpoint,
    attemptId: request.attemptId,
    attemptStatus,
    gates: CONTINUITY_GATES,
  });
}
