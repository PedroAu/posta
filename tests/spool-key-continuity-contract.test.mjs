import test from "node:test";
import assert from "node:assert/strict";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from "node:crypto";
import { readFileSync } from "node:fs";
import {
  canonicalContinuityBytes as C,
  canonicalContinuityRecordBytes as recordBytes,
  captureContinuityRecord as capture,
  parseContinuityRecord as parse,
  continuityDigest as H,
  continuitySha256 as sha,
  canonicalContinuityObservationBytes as wire,
  parseContinuityObservation as parseWire,
  continuityObservationSigningBytes as signing,
  CONTINUITY_MAX_BYTES,
} from "../server/intake/spool-key-continuity-contract.mjs";
import {
  canonicalOperationalSpoolKeyWitnessBytes,
  operationalSpoolKeyWitnessSigningBytes,
} from "../server/intake/operational-spool-key-witness.mjs";
import { createSpoolKeyReservationFixture } from "./helpers/spool-key-reservation-fixture.mjs";
import { buildOperationalSpoolKeyReservation } from "../server/intake/operational-spool-key-reservation.mjs";

const hash = "a".repeat(64),
  uuid = "00000000-0000-4000-8000-000000000001";
const key = generateKeyPairSync("ed25519"),
  publicSpki = key.publicKey
    .export({ format: "der", type: "spki" })
    .toString("base64url");
const sig = Buffer.alloc(64).toString("base64url");
const checkpoint = { version: "0", digest: hash };
const expectedHead = { revision: "0", digest: hash };
const originFence = {
  fenceDomainId: "fence",
  ownerInstanceId: "owner",
  scopeId: "scope",
  mode: "normal",
  predecessorScopeId: null,
};
const issuedAt = "2026-12-03T00:00:00.000Z",
  expiresAt = "2026-12-03T00:00:05.000Z";
const interval = {
  lowerMs: Date.parse(issuedAt),
  upperMs: Date.parse(issuedAt) + 1,
};
const sourceTable = {
  account: "123456789012",
  region: "us-east-2",
  tableName: "fixture-table",
  tableId: "00000000-0000-4000-8000-000000000002",
};
const sourceRoot = {
  protocol: "POSTA_SPOOL_KEY_ROOT_V1",
  authorityDomainId: "domain",
  signerSha256: sha(Buffer.from(publicSpki, "base64url")),
  witnessPinsSha256: hash,
  phase: "ACTIVE",
};
function records() {
  const anchor = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_ANCHOR_V1",
    authorityDomainId: "domain",
    installationId: "install",
    continuityIncarnationId: "incarnation",
    sourceTable,
    witness: {
      objectId: "object",
      witnessId: "witness",
      observerKeyId: "observer",
      namespaceIncarnationId: "namespace",
    },
    configurationSha256: hash,
    releaseSha256: hash,
    initialCheckpoint: checkpoint,
    trustKeys: Object.fromEntries(
      ["administrative", "auditor", "witness", "continuity"].map((name, i) => [
        `${name}KeySha256`,
        String(i).repeat(64),
      ]),
    ),
  };
  const head = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_HEAD_V1",
    anchorSha256: hash,
    revision: "0",
    phase: "UNPROVISIONED",
    checkpoint,
    pendingAttemptId: null,
    terminalDirective: null,
    activeKeys: [],
    revokedKeys: [],
    lastEventDigest: null,
  };
  const intent = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_RESERVE_V1",
    attemptId: uuid,
    action: "bootstrap",
    anchorSha256: hash,
    expectedHead,
    sourceOperationDigest: null,
    sourceOperationId: null,
    targetCheckpoint: checkpoint,
    targetRegistrySha256: null,
    newMaterials: [],
    authorizationNonce: hash,
    issuedAt,
    expiresAt,
    originFence,
  };
  const authorizationEvidence = {
    signature: sig,
    administrativePublicKeySpki: publicSpki,
    validityInterval: interval,
    sourceArtifacts: null,
  };
  const revoke = {
    protocol: "POSTA_SPOOL_KEY_CONTINUITY_REVOKE_V1",
    commandId: uuid,
    anchorSha256: hash,
    expectedHead,
    target: "REVOKED",
    reasonSha256: hash,
    authorizationNonce: hash,
    issuedAt,
    expiresAt,
    originFence,
  };
  const material = {
    purpose: "payload",
    keyId: "payload-key",
    epochId: "epoch",
    materialSha256: hash,
    materialCommitment: hash,
  };
  const request = {
    protocol: "POSTA_SPOOL_KEY_WITNESS_V1",
    authorityDomainId: "domain",
    objectId: "object",
    witnessId: "witness",
    observerKeyId: "observer",
    challenge: hash,
    request: "observe",
  };
  const observation = { ...request, head: checkpoint, issuedAt, expiresAt };
  const witnessBytes = canonicalOperationalSpoolKeyWitnessBytes({
    observation,
    signature: sign(
      null,
      operationalSpoolKeyWitnessSigningBytes(observation),
      key.privateKey,
    ).toString("base64url"),
  });
  const evidence = {
    audit: {
      payload: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUDIT_V1",
        anchorSha256: hash,
        attemptId: uuid,
        intentDigest: H("intent", intent),
        sourceCheckpoint: checkpoint,
        sourceSnapshotSha256: hash,
        sourceOperationDigest: null,
        witnessResponseSha256: sha(witnessBytes),
        executionFenceSha256: H("fence", originFence),
      },
      signature: sig,
    },
    witness: {
      request,
      responseBytes: witnessBytes.toString("base64url"),
      validityInterval: interval,
    },
    sourceArtifacts: {
      kind: "bootstrap",
      table: sourceTable,
      root: sourceRoot,
      registryPublicKeySpki: publicSpki,
      history: {
        initialGlobalHead: checkpoint,
        currentGlobalHead: checkpoint,
        items: [],
      },
    },
    executionFence: originFence,
  };
  return [
    { key: "ANCHOR", value: anchor },
    { key: "HEAD", value: head },
    {
      key: `INTENT#${uuid}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_INTENT_RECORD_V1",
        anchorSha256: hash,
        attemptId: uuid,
        intentDigest: H("intent", intent),
        intent,
        authorizationEvidence,
      },
    },
    {
      key: `COMMAND#${uuid}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_COMMAND_RECORD_V1",
        anchorSha256: hash,
        commandId: uuid,
        intentDigest: H("intent", revoke),
        intent: revoke,
        evidence: { authorizationEvidence, executionFence: originFence },
      },
    },
    {
      key: `AUTH#${hash}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_AUTH_RECORD_V1",
        anchorSha256: hash,
        authorizationNonce: hash,
        ownerKind: "RESERVE",
        ownerId: uuid,
        intentDigest: H("intent", intent),
      },
    },
    ...["MATERIAL", "KEY"].map((kind) => ({
      key: kind === "MATERIAL" ? `MATERIAL#${hash}` : "KEY#payload#payload-key",
      value: {
        protocol: `POSTA_SPOOL_KEY_CONTINUITY_${kind}_RECORD_V1`,
        anchorSha256: hash,
        attemptId: uuid,
        intentDigest: hash,
        sourceOperationDigest: hash,
        material,
      },
    })),
    {
      key: "EVENT#1",
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_EVENT_V1",
        anchorSha256: hash,
        revision: "1",
        previousEventDigest: null,
        kind: "RESERVE",
        intentDigest: H("intent", intent),
        previousHead: expectedHead,
        targetStateSha256: hash,
        evidenceDigest: null,
      },
    },
    {
      key: `RESULT#${uuid}`,
      value: {
        protocol: "POSTA_SPOOL_KEY_CONTINUITY_RESULT_V1",
        anchorSha256: hash,
        attemptId: uuid,
        intentDigest: H("intent", intent),
        checkpoint,
        confirmationRevision: "2",
        confirmationEventDigest: hash,
        evidenceDigest: H("evidence", evidence),
        evidence,
      },
    },
  ];
}

test("all nine namespaces round-trip syntactically; parsing is not ledger/auditor validation", () => {
  for (const row of records()) {
    const bytes = recordBytes(row),
      result = parse(row.key, bytes);
    assert.deepEqual(C(result), C(row));
    assert.ok(Object.isFrozen(result.value));
    assert.ok(Object.isFrozen(result));
  }
});

test("capture rejects a syntactically valid 32768-material HEAD above 8 MiB before returning data", () => {
  const row = records().find((entry) => entry.key === "HEAD");
  row.value.revision = "1";
  row.value.phase = "REVOKED";
  row.value.lastEventDigest = hash;
  row.value.terminalDirective = {
    commandId: uuid,
    target: "REVOKED",
    intentDigest: hash,
  };
  row.value.revokedKeys = Array.from({ length: 32768 }, (_, index) => ({
    purpose: "payload",
    keyId: `k${String(index).padStart(5, "0")}${"x".repeat(122)}`,
    epochId: "e".repeat(128),
    materialSha256: index.toString(16).padStart(64, "0"),
    materialCommitment: "b".repeat(64),
  }));
  const byteLength = Buffer.byteLength(JSON.stringify(row.value) + "\n");
  assert.ok(byteLength > CONTINUITY_MAX_BYTES, byteLength);
  assert.throws(() => capture(row), /continuity contract unavailable/);
  assert.throws(() => recordBytes(row), /continuity contract unavailable/);
  assert.throws(() =>
    parse("HEAD", Buffer.from(JSON.stringify(row.value) + "\n")),
  );
  // The same schema and long IDs are valid at a permitted byte size.
  row.value.revokedKeys = row.value.revokedKeys.slice(0, 100);
  assert.equal(capture(row).value.revokedKeys.length, 100);
});

test("canonical budget counts exact UTF-8 bytes, escaping, structural bytes and final LF", () => {
  assert.equal(
    C("x".repeat(CONTINUITY_MAX_BYTES - 3)).length,
    CONTINUITY_MAX_BYTES,
  );
  assert.throws(() => C("x".repeat(CONTINUITY_MAX_BYTES - 2)));
  const repeated = "é".repeat(Math.floor((CONTINUITY_MAX_BYTES - 3) / 2));
  assert.equal(C(repeated).length, CONTINUITY_MAX_BYTES - 1);
  assert.throws(() => C(`${repeated}é`));
  assert.throws(() => C("\u0000".repeat(Math.floor(CONTINUITY_MAX_BYTES / 6))));
  assert.equal(
    C({ a: [true, false, null, -3, "é", "\n"] }).length,
    Buffer.byteLength('{"a":[true,false,null,-3,"é","\\n"]}\n'),
  );
});

test("advance artifacts retain existing registry bytes and reject cross-variant/foreign-store data", () => {
  const source = createSpoolKeyReservationFixture(),
    built = buildOperationalSpoolKeyReservation(source.input);
  const { administrativePublicKey, registryRecords, ...reservationOptions } =
    source.input;
  const sourceArtifacts = {
    reservationOptions: {
      ...reservationOptions,
      registryRecords: registryRecords.map((bytes) =>
        bytes.toString("base64url"),
      ),
    },
    registryPublicKeySpki: administrativePublicKey
      .export({ type: "spki", format: "der" })
      .toString("base64url"),
  };
  const row = records().find((row) => row.key.startsWith("INTENT#"));
  const materialRows = built.expectedItems.filter((item) =>
    item.sk.S.startsWith("MATERIAL#"),
  );
  row.value.intent = {
    ...row.value.intent,
    action: "advance",
    sourceOperationId: source.input.operationId,
    sourceOperationDigest: built.operationDigest,
    targetCheckpoint: built.nextGlobalHead,
    targetRegistrySha256: built.registryDigest,
    newMaterials: materialRows.map((item) => ({
      purpose: item.purpose.S,
      keyId: item.key_id.S,
      epochId: item.key_epoch_id.S,
      materialSha256: item.material_sha256.S,
      materialCommitment: item.material_commitment.S,
    })),
  };
  row.value.intentDigest = H("intent", row.value.intent);
  row.value.authorizationEvidence.sourceArtifacts = sourceArtifacts;
  assert.deepEqual(
    recordBytes(parse(row.key, recordBytes(row))),
    recordBytes(row),
  );
  const extra = structuredClone(row);
  extra.value.authorizationEvidence.sourceArtifacts.history = {};
  assert.throws(() => capture(extra));
  const main = structuredClone(row);
  const registry = JSON.parse(
    Buffer.from(
      main.value.authorizationEvidence.sourceArtifacts.reservationOptions
        .registryRecords[0],
      "base64url",
    ),
  );
  registry.payload.storeId = "main";
  main.value.authorizationEvidence.sourceArtifacts.reservationOptions.registryRecords[0] =
    Buffer.from(JSON.stringify(registry) + "\n").toString("base64url");
  assert.throws(() => capture(main));
});

test("each persisted field is required and schema/protocol/key mutations are rejected", () => {
  for (const row of records()) {
    for (const field of Object.keys(row.value)) {
      const value = structuredClone(row.value);
      delete value[field];
      assert.throws(
        () => capture({ key: row.key, value }),
        `${row.key}: missing ${field}`,
      );
      assert.throws(
        () =>
          capture({
            key: row.key,
            value: { ...row.value, [field]: { invalid: true } },
          }),
        `${row.key}: wrong type ${field}`,
      );
    }
    assert.throws(() =>
      capture({ key: row.key, value: { ...row.value, extra: true } }),
    );
    assert.throws(() =>
      capture({
        key: row.key,
        value: { ...row.value, protocol: "POSTA_MAIN_V1" },
      }),
    );
    assert.throws(() => capture({ key: `${row.key}#extra`, value: row.value }));
    assert.throws(() =>
      parse(row.key, Buffer.from(recordBytes(row).toString().trim())),
    );
  }
});

test("canonical capture never invokes getters/proxies/iterators or accepts sparse/oversize/deep data", () => {
  let accessed = false;
  const evil = {};
  Object.defineProperty(evil, "x", {
    get() {
      accessed = true;
      throw Error("accessed");
    },
  });
  assert.throws(() => C(evil));
  assert.throws(() =>
    C(
      new Proxy(
        {},
        {
          ownKeys() {
            accessed = true;
            return [];
          },
        },
      ),
    ),
  );
  const array = [1];
  array[Symbol.iterator] = () => {
    accessed = true;
    throw Error("iterator");
  };
  assert.throws(() => C(array));
  assert.throws(() => C(Array(2)));
  assert.throws(() => C(Array(32769).fill(0)));
  assert.throws(() => C("a".repeat(8 * 1024 * 1024)));
  let deep = {};
  for (let i = 0; i < 18; i++) deep = { deep };
  assert.throws(() => C(deep));
  assert.throws(() => C({ bad: "\ud800" }));
  assert.throws(() => C({ bad: -0 }));
  assert.equal(accessed, false);
});

test("canonical wire rejects duplicate keys, CRLF, extra bytes and invalid UTF8", () => {
  const row = records()[1],
    bytes = recordBytes(row);
  for (const candidate of [
    Buffer.from(
      bytes
        .toString()
        .replace('"revision":"0"', '"revision":"0","revision":"1"'),
    ),
    Buffer.from(bytes.toString().replace(/\n$/, "\r\n")),
    Buffer.concat([bytes, Buffer.from(" ")]),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]),
    Buffer.from([0xff]),
  ])
    assert.throws(() => parse(row.key, candidate));
  for (const revision of ["01", "-1", "18446744073709551616", 0])
    assert.throws(() =>
      capture({ key: "HEAD", value: { ...row.value, revision } }),
    );
  const inconsistent = { ...row.value, pendingAttemptId: uuid };
  assert.throws(() => capture({ key: "HEAD", value: inconsistent }));
});

test("intent digests, RESULT evidence and discriminated source variants cannot silently change", () => {
  const intent = records().find((x) => x.key.startsWith("INTENT#"));
  assert.throws(() =>
    capture({
      ...intent,
      value: { ...intent.value, intentDigest: "f".repeat(64) },
    }),
  );
  const result = records().find((x) => x.key.startsWith("RESULT#"));
  const changed = structuredClone(result);
  changed.value.evidence.audit.payload.witnessResponseSha256 = "b".repeat(64);
  assert.throws(() => capture(changed));
  const union = structuredClone(result);
  union.value.evidence.sourceArtifacts.reservation = {};
  assert.throws(() => capture(union));
  const main = structuredClone(result);
  main.value.evidence.witness.responseBytes =
    Buffer.from('{"receipt":{}}\n').toString("base64url");
  assert.throws(() => capture(main));
});

test("architecture vector: exact 868 bytes, request hash, signing domain and Ed25519 signature", () => {
  const doc = readFileSync(
    new URL(
      "../docs/architecture/contrato-local-continuidade-witness-story-1.1.1.md",
      import.meta.url,
    ),
    "utf8",
  );
  const blocks = [...doc.matchAll(/```json\n([\s\S]*?)\n```/g)].map((match) =>
    Buffer.from(match[1] + "\n"),
  );
  assert.equal(blocks.length, 2);
  const [request, response] = blocks;
  const parsed = parseWire(response);
  assert.deepEqual(wire(parsed), response);
  assert.equal(
    H("observation-request", JSON.parse(request)),
    parsed.payload.requestSha256,
  );
  assert.equal(
    sha(signing(parsed.payload)),
    "cd1df2be91a41b9a6e60bba5b02742f34fa8283348e4846f063537d0051b3837",
  );
  assert.equal(response.length, 868);
  assert.equal(
    sha(response),
    "8ff3e86879cdb4f4ade0722536e3c8879232a45e7f23d54e69879c503cb7fe52",
  );
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      Buffer.alloc(32),
    ]),
    format: "der",
    type: "pkcs8",
  });
  assert.equal(
    sign(null, signing(parsed.payload), privateKey).toString("base64url"),
    parsed.signature,
  );
  assert.ok(
    verify(
      null,
      signing(parsed.payload),
      createPublicKey(privateKey),
      Buffer.from(parsed.signature, "base64url"),
    ),
  );
  for (const prefix of [
    "posta/spool-key-witness/ed25519/v1\n",
    "posta/spool-key-continuity/audit/v1\n",
  ])
    assert.equal(
      verify(
        null,
        Buffer.concat([Buffer.from(prefix), C(parsed.payload)]),
        createPublicKey(privateKey),
        Buffer.from(parsed.signature, "base64url"),
      ),
      false,
    );
});

test("JSON escaping budgets include every control character and reject expansion overflow", () => {
  const controls = Array.from({ length: 32 }, (_, index) =>
    String.fromCharCode(index),
  ).join("");
  const value = controls + '\"\\' + "é😀";
  assert.equal(C(value).toString(), JSON.stringify(value) + "\n");
  const maximumControls = Math.floor((CONTINUITY_MAX_BYTES - 3) / 6);
  const nearLimit = "\u0000".repeat(maximumControls);
  assert.equal(C(nearLimit).length, maximumControls * 6 + 3);
  assert.throws(() => C(nearLimit + "\u0000"));
  assert.throws(() => C(Array(0xffffffff)));
});
