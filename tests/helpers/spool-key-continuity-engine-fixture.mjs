// Pure synthetic snapshots. This helper does not provide durable storage or a fence.
import { generateKeyPairSync, sign } from "node:crypto";
import {
  canonicalContinuityBytes as C,
  continuityDigest as H,
  continuitySha256 as sha,
} from "../../server/intake/spool-key-continuity-contract.mjs";
import { createSpoolKeyReservationFixture } from "./spool-key-reservation-fixture.mjs";
import { buildOperationalSpoolKeyReservation } from "../../server/intake/operational-spool-key-reservation.mjs";
import {
  canonicalOperationalSpoolKeyRegistryBytes,
  operationalSpoolKeyRegistrySigningBytes,
} from "../../server/intake/operational-spool-key-registry.mjs";
import {
  operationalSpoolKeyWitnessPinsBytes,
  canonicalOperationalSpoolKeyWitnessBytes,
  operationalSpoolKeyWitnessSigningBytes,
} from "../../server/intake/operational-spool-key-witness.mjs";
const clone = (value) => JSON.parse(C(value));
export const continuityFixtureId = (index) =>
  `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;
export function applyContinuityPlanFixture(snapshot, result) {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined
  )
    throw Error("fixture unavailable");
  if (result.classification !== "PLAN")
    throw Error(`no plan: ${result.classification}`);
  if (
    JSON.stringify(result.plan.expectedHead) !==
    JSON.stringify({
      revision: snapshot.head.revision,
      digest: H("head", snapshot.head),
    })
  )
    throw Error("CAS conflict");
  const next = clone(snapshot),
    rows = new Map(next.records.map((row) => [row.key, row]));
  if (result.plan.assertAbsent.some((key) => rows.has(key)))
    throw Error("CAS conflict");
  for (const row of result.plan.insertRecords) rows.set(row.key, clone(row));
  next.records = [...rows.values()].sort((a, b) =>
    Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)),
  );
  next.head = clone(result.plan.nextHead);
  return next;
}
export function createContinuityEngineFixture() {
  if (
    process.env.NODE_ENV === "production" ||
    process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined
  )
    throw Error("fixture unavailable");
  const roles = ["administrative", "auditor", "witness", "continuity"];
  const keys = Object.fromEntries(
    roles.map((role) => [role, generateKeyPairSync("ed25519")]),
  );
  const publicKeys = Object.fromEntries(
    roles.map((role) => [
      `${role}PublicKeySpki`,
      keys[role].publicKey
        .export({ format: "der", type: "spki" })
        .toString("base64url"),
    ]),
  );
  const trustKeys = Object.fromEntries(
    roles.map((role) => [
      `${role}KeySha256`,
      sha(Buffer.from(publicKeys[`${role}PublicKeySpki`], "base64url")),
    ]),
  );
  const witnessPins = {
    authorityDomainId: "fixture-domain",
    objectId: "global-head",
    witnessId: "fixture-witness",
    observerKeyId: "observer",
    signingKeySha256: trustKeys.witnessKeySha256,
  };
  const source = createSpoolKeyReservationFixture({
    pair: keys.administrative,
    witnessPinsSha256: sha(operationalSpoolKeyWitnessPinsBytes(witnessPins)),
  });
  const anchor = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_ANCHOR_V1",
    authorityDomainId: "fixture-domain",
    installationId: "installation-a",
    continuityIncarnationId: "ledger-incarnation",
    sourceTable: source.input.table,
    witness: {
      objectId: witnessPins.objectId,
      witnessId: witnessPins.witnessId,
      observerKeyId: witnessPins.observerKeyId,
      namespaceIncarnationId: "namespace-1",
    },
    configurationSha256: "1".repeat(64),
    releaseSha256: "2".repeat(64),
    initialCheckpoint: source.input.globalHead,
    trustKeys,
  };
  const anchorSha256 = H("anchor", anchor);
  const snapshot = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_SNAPSHOT_V1",
    anchor,
    publicKeys,
    head: {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_HEAD_V1",
      anchorSha256,
      revision: "0",
      phase: "UNPROVISIONED",
      checkpoint: anchor.initialCheckpoint,
      pendingAttemptId: null,
      terminalDirective: null,
      activeKeys: [],
      revokedKeys: [],
      lastEventDigest: null,
    },
    records: [],
  };
  const issuedAt = "2026-12-03T00:00:00.000Z",
    expiresAt = "2026-12-03T00:05:00.000Z";
  const validityInterval = {
    lowerMs: Date.parse(issuedAt),
    upperMs: Date.parse(issuedAt) + 1,
  };
  const originFence = {
    fenceDomainId: "fence",
    ownerInstanceId: "owner",
    scopeId: "scope",
    mode: "normal",
    predecessorScopeId: null,
  };
  const headRef = (snapshot) => ({
    revision: snapshot.head.revision,
    digest: H("head", snapshot.head),
  });
  const signature = (role, prefix, value) =>
    sign(
      null,
      Buffer.concat([Buffer.from(prefix), C(value)]),
      keys[role].privateKey,
    ).toString("base64url");
  function authorize(
    intent,
    sourceArtifacts = null,
    interval = validityInterval,
  ) {
    return {
      signature: signature(
        "administrative",
        "posta/spool-key-continuity/authorize/v1\n",
        intent,
      ),
      administrativePublicKeySpki: publicKeys.administrativePublicKeySpki,
      validityInterval: interval,
      sourceArtifacts,
    };
  }
  function bootstrap(current = snapshot, index = 1) {
    const intent = {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_RESERVE_V1",
      attemptId: continuityFixtureId(index),
      action: "bootstrap",
      anchorSha256,
      expectedHead: headRef(current),
      sourceOperationDigest: null,
      sourceOperationId: null,
      targetCheckpoint: anchor.initialCheckpoint,
      targetRegistrySha256: null,
      newMaterials: [],
      authorizationNonce: sha(`nonce-${index}`),
      issuedAt,
      expiresAt,
      originFence,
    };
    return { intent, authorization: authorize(intent) };
  }
  const initialBuilt = buildOperationalSpoolKeyReservation(source.input);
  const initialRows = initialBuilt.expectedItems
    .filter(
      (row) =>
        row.sk.S === "ROOT" ||
        (row.pk.S.startsWith("SPOOLKEYGLOBAL#") && row.sk.S === "HEAD"),
    )
    .map((row) =>
      row.sk.S === "HEAD"
        ? {
            ...row,
            version: { N: "0" },
            digest: { S: anchor.initialCheckpoint.digest },
          }
        : row,
    );
  const initialSource = {
    kind: "bootstrap",
    table: source.input.table,
    root: source.input.root,
    registryPublicKeySpki: publicKeys.administrativePublicKeySpki,
    history: {
      initialGlobalHead: anchor.initialCheckpoint,
      currentGlobalHead: anchor.initialCheckpoint,
      items: initialRows.sort((a, b) =>
        Buffer.compare(
          Buffer.from(`${a.pk.S}\0${a.sk.S}`),
          Buffer.from(`${b.pk.S}\0${b.sk.S}`),
        ),
      ),
    },
  };
  function advance(current, index = 2, previous = null) {
    let registryRecords = source.input.registryRecords;
    let fingerprints = source.input.materialFingerprints;
    if (previous) {
      const old = JSON.parse(previous.options.registryRecords.at(-1)).payload;
      const payload = {
        ...old,
        version: String(BigInt(old.version) + 1n),
        previousDigest: sha(previous.options.registryRecords.at(-1)),
        generationId: `generation-${index}`,
        epochId: `epoch-${index}`,
        entries: old.entries.map((entry) => ({
          purpose: entry.purpose,
          keyId: `${entry.purpose}-${index}`,
          epochId: `${entry.purpose}-epoch-${index}`,
          materialCommitment: sha(`commitment-${entry.purpose}-${index}`),
          firstGenerationId: `generation-${index}`,
        })),
        nonceHead: {
          position: "0",
          version: String(index * 2),
          commitment: sha(`nonce-${index}`),
          snapshot: sha(`snapshot-${index}`),
        },
      };
      const record = canonicalOperationalSpoolKeyRegistryBytes({
        payload,
        signature: sign(
          null,
          operationalSpoolKeyRegistrySigningBytes(payload),
          keys.administrative.privateKey,
        ).toString("base64url"),
      });
      registryRecords = [...previous.options.registryRecords, record];
      fingerprints = ["payload", "dedup"].map((purpose) => ({
        purpose,
        materialSha256: sha(`material-${purpose}-${index}`),
      }));
    }
    const options = {
      ...source.input,
      registryRecords,
      materialFingerprints: fingerprints,
      globalHead: current.head.checkpoint,
      operationId: continuityFixtureId(index + 100),
    };
    const built = buildOperationalSpoolKeyReservation(options);
    const { administrativePublicKey: _key, ...reservationOptions } = options;
    const reservation = {
      reservationOptions: {
        ...reservationOptions,
        registryRecords: registryRecords.map((bytes) =>
          bytes.toString("base64url"),
        ),
      },
      registryPublicKeySpki: publicKeys.administrativePublicKeySpki,
    };
    const intent = {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_RESERVE_V1",
      attemptId: continuityFixtureId(index),
      action: "advance",
      anchorSha256,
      expectedHead: headRef(current),
      sourceOperationId: options.operationId,
      sourceOperationDigest: built.operationDigest,
      targetCheckpoint: built.nextGlobalHead,
      targetRegistrySha256: built.registryDigest,
      newMaterials: built.expectedItems
        .filter((row) => row.sk.S.startsWith("MATERIAL#"))
        .map((row) => ({
          purpose: row.purpose.S,
          keyId: row.key_id.S,
          epochId: row.key_epoch_id.S,
          materialSha256: row.material_sha256.S,
          materialCommitment: row.material_commitment.S,
        })),
      authorizationNonce: sha(`nonce-${index}`),
      issuedAt,
      expiresAt,
      originFence: { ...originFence, scopeId: `scope-${index}` },
    };
    const rows = new Map();
    for (const row of [
      ...(previous?.source.history.items ?? initialRows),
      ...built.expectedItems,
    ])
      rows.set(`${row.pk.S}\0${row.sk.S}`, row);
    const history = {
      initialGlobalHead: anchor.initialCheckpoint,
      currentGlobalHead: built.nextGlobalHead,
      items: [...rows.values()].sort((a, b) =>
        Buffer.compare(
          Buffer.from(`${a.pk.S}\0${a.sk.S}`),
          Buffer.from(`${b.pk.S}\0${b.sk.S}`),
        ),
      ),
    };
    return {
      intent,
      authorization: authorize(intent, reservation),
      source: { kind: "advance", reservation, history },
      options,
      built,
    };
  }
  function evidence(
    intent,
    artifacts = initialSource,
    executionFence = intent.originFence,
  ) {
    const request = {
      protocol: "POSTA_SPOOL_KEY_WITNESS_V1",
      authorityDomainId: anchor.authorityDomainId,
      objectId: witnessPins.objectId,
      witnessId: witnessPins.witnessId,
      observerKeyId: witnessPins.observerKeyId,
      challenge: sha(`challenge-${intent.attemptId}`),
      request: "observe",
    };
    const observation = {
      ...request,
      head: artifacts.history.currentGlobalHead,
      issuedAt,
      expiresAt: "2026-12-03T00:00:05.000Z",
    };
    const bytes = canonicalOperationalSpoolKeyWitnessBytes({
      observation,
      signature: sign(
        null,
        operationalSpoolKeyWitnessSigningBytes(observation),
        keys.witness.privateKey,
      ).toString("base64url"),
    });
    const witness = {
      request,
      responseBytes: bytes.toString("base64url"),
      validityInterval,
    };
    const payload = {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUDIT_V1",
      anchorSha256,
      attemptId: intent.attemptId,
      intentDigest: H("intent", intent),
      sourceCheckpoint: artifacts.history.currentGlobalHead,
      sourceSnapshotSha256: H("source", artifacts),
      sourceOperationDigest: intent.sourceOperationDigest,
      witnessResponseSha256: sha(bytes),
      executionFenceSha256: H("fence", executionFence),
    };
    return {
      audit: {
        payload,
        signature: signature(
          "auditor",
          "posta/spool-key-continuity/audit/v1\n",
          payload,
        ),
      },
      witness,
      sourceArtifacts: artifacts,
      executionFence,
    };
  }
  const confirmationRequest = (current, intent, evidence) => ({
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_CONFIRM_V1",
    anchorSha256,
    attemptId: intent.attemptId,
    intentDigest: H("intent", intent),
    expectedHead: headRef(current),
    evidenceDigest: H("evidence", evidence),
  });
  function revoke(current, index = 50, target = "REVOKED") {
    const intent = {
      protocol: "POSTA_SPOOL_KEY_CONTINUITY_REVOKE_V1",
      commandId: continuityFixtureId(index),
      anchorSha256,
      expectedHead: headRef(current),
      target,
      reasonSha256: sha("synthetic reason"),
      authorizationNonce: sha(`nonce-${index}`),
      issuedAt,
      expiresAt,
      originFence: { ...originFence, scopeId: `revoke-${index}` },
    };
    return {
      intent,
      evidence: {
        authorizationEvidence: authorize(intent),
        executionFence: intent.originFence,
      },
    };
  }
  const observeRequest = (attemptId) => ({
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_OBSERVE_V1",
    anchorSha256,
    challenge: "a".repeat(64),
    attemptId,
  });
  return {
    snapshot,
    keys,
    source,
    initialSource,
    bootstrap,
    advance,
    evidence,
    confirmationRequest,
    revoke,
    authorize,
    observeRequest,
    signature,
    validityInterval,
    headRef,
  };
}
