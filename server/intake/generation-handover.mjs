// Cryptographic statement for a future administrative generation handover.
// This is not an authority, a freshness source, a host fence or permission to
// reset a journal. Callers must independently establish current pins, verify
// both journal states and reconcile the transactional handover before use.
import {
	createHash,
	createHmac,
	KeyObject,
	timingSafeEqual,
	verify,
} from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { mediatorBindingBytes } from "./mediator-binding-bytes.mjs";
import { verifySignedAuthorityAnchor } from "./signed-authority-anchor.mjs";
import { computeCandidateOrderedSpoolCommitmentAsync } from "./spool-checkpoint.mjs";

const idPattern = /^[A-Za-z0-9._-]{1,128}$/;
const hashPattern = /^[a-f0-9]{64}$/;
const max = (1n << 64n) - 1n;
const keys = [
	"format",
	"handoverId",
	"installationId",
	"storeId",
	"oldGenerationId",
	"newGenerationId",
	"oldEpochId",
	"newEpochId",
	"oldRootVersion",
	"newRootVersion",
	"oldBindingDigest",
	"newBindingDigest",
	"oldHead",
	"newGenesis",
];
const headKeys = ["position", "version", "commitment", "snapshot"];
const verifiedStatements = new WeakSet();
const bad = () => new Error("generation handover unavailable");
const number = (value) =>
	typeof value === "string" &&
	/^(0|[1-9][0-9]{0,19})$/.test(value) &&
	BigInt(value) <= max;
const hash = (value) => typeof value === "string" && hashPattern.test(value);
const id = (value) => typeof value === "string" && idPattern.test(value);

function head(input) {
	const value = capturePlainData(input, headKeys);
	if (
		Object.keys(value).length !== headKeys.length ||
		!number(value.position) ||
		!number(value.version) ||
		!hash(value.commitment) ||
		!hash(value.snapshot)
	)
		throw bad();
	return Object.freeze(
		Object.fromEntries(headKeys.map((key) => [key, value[key]])),
	);
}

function capture(input) {
	const value = capturePlainData(input, keys);
	if (
		Object.keys(value).length !== keys.length ||
		value.format !== 1 ||
		![
			"handoverId",
			"installationId",
			"storeId",
			"oldGenerationId",
			"newGenerationId",
			"oldEpochId",
			"newEpochId",
		].every((key) => id(value[key])) ||
		value.oldGenerationId === value.newGenerationId ||
		!number(value.oldRootVersion) ||
		!number(value.newRootVersion) ||
		BigInt(value.newRootVersion) <= BigInt(value.oldRootVersion) ||
		!hash(value.oldBindingDigest) ||
		!hash(value.newBindingDigest)
	)
		throw bad();
	return Object.freeze({
		...value,
		oldHead: head(value.oldHead),
		newGenesis: head(value.newGenesis),
	});
}

export function generationHandoverSigningBytes(payload) {
	const p = capture(payload);
	return Buffer.from(
		JSON.stringify([
			"posta/generation-handover/ed25519/v1",
			...keys
				.filter((key) => key !== "oldHead" && key !== "newGenesis")
				.map((key) => p[key]),
			...headKeys.map((key) => p.oldHead[key]),
			...headKeys.map((key) => p.newGenesis[key]),
		]),
		"utf8",
	);
}

// Binds the new genesis to the prior head and both mediator bindings. Only
// the commitment being derived is excluded, avoiding a circular definition.
// This is not evidence that the head, snapshot or key are current or durable.
export function generationHandoverGenesisCommitment(payload, integrityKey) {
	const p = capture(payload);
	if (!(integrityKey instanceof Uint8Array) || integrityKey.byteLength !== 32)
		throw bad();
	const key = Buffer.from(integrityKey);
	try {
		const fields = [
			"posta/generation-genesis/hmac-sha256/v1",
			...keys
				.filter((name) => name !== "oldHead" && name !== "newGenesis")
				.map((name) => p[name]),
			...headKeys.map((name) => p.oldHead[name]),
			p.newGenesis.position,
			p.newGenesis.version,
			p.newGenesis.snapshot,
		];
		return createHmac("sha256", key)
			.update(JSON.stringify(fields), "utf8")
			.digest("hex");
	} finally {
		key.fill(0);
	}
}

export function verifyGenerationHandover({
	envelope,
	publicKey,
	oldBinding,
	newBinding,
	oldAnchor,
	newAnchor,
	expectedDigest,
}) {
	const e = capturePlainData(envelope, ["payload", "signature"]);
	if (
		Object.keys(e).length !== 2 ||
		!(publicKey instanceof KeyObject) ||
		publicKey.type !== "public" ||
		publicKey.asymmetricKeyType !== "ed25519" ||
		!hash(expectedDigest) ||
		typeof e.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(e.signature)
	)
		throw bad();
	const signature = Buffer.from(e.signature, "base64url");
	if (
		signature.length !== 64 ||
		signature.toString("base64url") !== e.signature
	)
		throw bad();
	const payload = capture(e.payload);
	const bytes = generationHandoverSigningBytes(payload);
	const digest = createHash("sha256").update(bytes).digest();
	if (
		!timingSafeEqual(digest, Buffer.from(expectedDigest, "hex")) ||
		!verify(null, bytes, publicKey, signature)
	)
		throw bad();
	const bindings = [oldBinding, newBinding].map((binding) => {
		const bytes = mediatorBindingBytes(binding);
		const copy = capturePlainData(binding, [
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"apiId",
			"certificateSha256",
			"anchorDigest",
			"rootVersion",
		]);
		return {
			binding: copy,
			digest: createHash("sha256").update(bytes).digest("hex"),
		};
	});
	const [old, next] = bindings;
	if (
		old.digest !== payload.oldBindingDigest ||
		next.digest !== payload.newBindingDigest ||
		old.binding.installationId !== payload.installationId ||
		next.binding.installationId !== payload.installationId ||
		old.binding.storeId !== payload.storeId ||
		next.binding.storeId !== payload.storeId ||
		old.binding.generationId !== payload.oldGenerationId ||
		next.binding.generationId !== payload.newGenerationId ||
		old.binding.epochId !== payload.oldEpochId ||
		next.binding.epochId !== payload.newEpochId ||
		old.binding.rootVersion !== payload.oldRootVersion ||
		next.binding.rootVersion !== payload.newRootVersion
	)
		throw bad();
	const verifyAnchor = (anchor, binding) =>
		verifySignedAuthorityAnchor({
			envelope: anchor,
			publicKey,
			expectedInstallationId: payload.installationId,
			expectedStoreId: payload.storeId,
			expectedRootVersion: binding.rootVersion,
			expectedAnchorDigest: binding.anchorDigest,
		}).table;
	const oldTable = verifyAnchor(oldAnchor, old.binding),
		newTable = verifyAnchor(newAnchor, next.binding);
	if (
		["account", "region", "tableName", "tableId"].some(
			(key) => oldTable[key] !== newTable[key],
		)
	)
		throw bad();
	const verified = Object.freeze({
		handover: payload,
		table: oldTable,
		digest: expectedDigest,
		clean: false,
		admission: false,
		ack: false,
	});
	verifiedStatements.add(verified);
	return verified;
}

// Candidate administrative transaction only; no send, authority or ACK. It
// requires independently authenticated pins and separately held host fencing.
// Both generations need durable registry entries, provisioned by a trusted
// administrative procedure; the old one must already exist. The new entry is
// never deleted so a future handover cannot reuse that generation identity.
export function buildGenerationHandoverTransaction(verified) {
	if (!verifiedStatements.has(verified)) throw bad();
	const { handover: p, table, digest } = verified;
	if (
		BigInt(p.oldHead.version) >= max ||
		BigInt(p.newGenesis.version) !== BigInt(p.oldHead.version) + 1n ||
		p.newGenesis.position !== "0"
	)
		throw bad();
	const s = (value) => ({ S: value }),
		n = (value) => ({ N: value });
	const pk = s(`INSTALL#${p.installationId}#STORE#${p.storeId}`);
	const state = { pk, sk: s("STATE") };
	const oldGeneration = { pk, sk: s(`GEN#${p.oldGenerationId}`) };
	const newGeneration = { pk, sk: s(`GEN#${p.newGenerationId}`) };
	return {
		TransactItems: [
			{
				Update: {
					TableName: table.tableName,
					Key: state,
					UpdateExpression:
						"SET generation_id = :newGeneration, epoch_id = :newEpoch, version = :newVersion, #position = :newPosition, commitment = :newCommitment, #state = :handover",
					ConditionExpression:
						"protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :oldGeneration AND epoch_id = :oldEpoch AND version = :oldVersion AND #position = :oldPosition AND commitment = :oldCommitment AND #state = :confirmed AND attribute_not_exists(operation_id)",
					ExpressionAttributeNames: {
						"#position": "position",
						"#state": "state",
					},
					ExpressionAttributeValues: {
						":protocol": n("1"),
						":installation": s(p.installationId),
						":store": s(p.storeId),
						":oldGeneration": s(p.oldGenerationId),
						":newGeneration": s(p.newGenerationId),
						":oldEpoch": s(p.oldEpochId),
						":newEpoch": s(p.newEpochId),
						":oldVersion": n(p.oldHead.version),
						":newVersion": n(p.newGenesis.version),
						":oldPosition": n(p.oldHead.position),
						":newPosition": n(p.newGenesis.position),
						":oldCommitment": s(p.oldHead.commitment),
						":newCommitment": s(p.newGenesis.commitment),
						":confirmed": s("CONFIRMED"),
						":handover": s("HANDOVER"),
					},
				},
			},
			{
				ConditionCheck: {
					TableName: table.tableName,
					Key: oldGeneration,
					ConditionExpression:
						"generation_id = :generation AND binding_digest = :binding",
					ExpressionAttributeValues: {
						":generation": s(p.oldGenerationId),
						":binding": s(p.oldBindingDigest),
					},
				},
			},
			{
				Put: {
					TableName: table.tableName,
					Item: {
						...newGeneration,
						generation_id: s(p.newGenerationId),
						binding_digest: s(p.newBindingDigest),
						handover_digest: s(digest),
						old_generation_id: s(p.oldGenerationId),
						old_position: n(p.oldHead.position),
						old_version: n(p.oldHead.version),
						old_commitment: s(p.oldHead.commitment),
						old_snapshot: s(p.oldHead.snapshot),
						new_position: n(p.newGenesis.position),
						new_version: n(p.newGenesis.version),
						new_commitment: s(p.newGenesis.commitment),
						new_snapshot: s(p.newGenesis.snapshot),
						handover_id: s(p.handoverId),
					},
					ConditionExpression:
						"attribute_not_exists(pk) AND attribute_not_exists(sk)",
				},
			},
		],
	};
}

// Laboratory-only construction of the final CAS. A matching DynamoDB state
// is not proof of a durable staged journal or of physical host fencing. Do not
// expose this transaction through a production administrative endpoint until
// both proofs and recovery of unknown outcomes are enforced independently.
export function buildExperimentalGenerationHandoverFinalization(verified) {
	if (process.env.NODE_ENV === "production") throw bad();
	const original = buildGenerationHandoverTransaction(verified).TransactItems;
	const { handover: p, table } = verified;
	const s = (value) => ({ S: value }),
		n = (value) => ({ N: value });
	const originalOld = original[1].ConditionCheck;
	const item = original[2].Put.Item;
	const names = {},
		values = {};
	const conditions = Object.entries(item)
		.filter(([key]) => key !== "pk" && key !== "sk")
		.map(([key, value], index) => {
			names[`#f${index}`] = key;
			values[`:v${index}`] = value;
			return `#f${index} = :v${index}`;
		});
	return {
		TransactItems: [
			{
				Update: {
					TableName: table.tableName,
					Key: original[0].Update.Key,
					UpdateExpression: "SET #state = :confirmed",
					ConditionExpression:
						"protocol = :protocol AND installation_id = :installation AND store_id = :store AND generation_id = :generation AND epoch_id = :epoch AND version = :version AND #position = :position AND commitment = :commitment AND #state = :handover AND attribute_not_exists(operation_id)",
					ExpressionAttributeNames: {
						"#state": "state",
						"#position": "position",
					},
					ExpressionAttributeValues: {
						":protocol": n("1"),
						":installation": s(p.installationId),
						":store": s(p.storeId),
						":generation": s(p.newGenerationId),
						":epoch": s(p.newEpochId),
						":version": n(p.newGenesis.version),
						":position": n(p.newGenesis.position),
						":commitment": s(p.newGenesis.commitment),
						":handover": s("HANDOVER"),
						":confirmed": s("CONFIRMED"),
					},
				},
			},
			{ ConditionCheck: originalOld },
			{
				ConditionCheck: {
					TableName: table.tableName,
					Key: { pk: item.pk, sk: item.sk },
					ConditionExpression: conditions.join(" AND "),
					ExpressionAttributeNames: names,
					ExpressionAttributeValues: values,
				},
			},
		],
	};
}

// A transactional snapshot can establish that the exact handover was
// recorded, not that local journals are durable, the table is current, the
// host is fenced, or another earlier request cannot still arrive. Absence is
// deliberately UNCERTAIN rather than a reason to retry or initialize.
export function buildGenerationHandoverObservation(verified) {
	const items = buildGenerationHandoverTransaction(verified).TransactItems;
	return {
		TransactItems: [items[0].Update, items[1].ConditionCheck, items[2].Put].map(
			(entry) => ({
				Get: {
					TableName: entry.TableName,
					Key: entry.Key || { pk: entry.Item.pk, sk: entry.Item.sk },
				},
			}),
		),
	};
}

// Compare an executor-authenticated local journal head with the signed old
// identity. This does not attest that the supplied executor owns the host.
export function matchesGenerationHandoverOldHead(verified, identity, head) {
	if (!verifiedStatements.has(verified)) throw bad();
	const i = capturePlainData(identity, [
		"installationId",
		"storeId",
		"generationId",
		"epochId",
	]);
	const h = capturePlainData(head, headKeys);
	if (Object.keys(i).length !== 4 || Object.keys(h).length !== headKeys.length)
		return false;
	const p = verified.handover;
	return (
		i.installationId === p.installationId &&
		i.storeId === p.storeId &&
		i.generationId === p.oldGenerationId &&
		i.epochId === p.oldEpochId &&
		headKeys.every((key) => h[key] === p.oldHead[key])
	);
}

export function matchesGenerationHandoverNewHead(verified, identity, head) {
	if (!verifiedStatements.has(verified)) throw bad();
	const i = capturePlainData(identity, [
		"installationId",
		"storeId",
		"generationId",
		"epochId",
	]);
	const h = capturePlainData(head, headKeys);
	if (Object.keys(i).length !== 4 || Object.keys(h).length !== headKeys.length)
		return false;
	const p = verified.handover;
	return (
		i.installationId === p.installationId &&
		i.storeId === p.storeId &&
		i.generationId === p.newGenerationId &&
		i.epochId === p.newEpochId &&
		headKeys.every((key) => h[key] === p.newGenesis[key])
	);
}

export function inspectGenerationHandoverObservation(verified, response) {
	return inspectHandoverState(
		verified,
		response,
		"HANDOVER",
		"HANDOVER_RECORDED",
	);
}

// Only the exact post-finalization genesis and both registry records are
// recognized. Once another operation starts, or a response is ambiguous, a
// separate reconciliation is needed; this result never grants admission.
export function inspectExperimentalGenerationFinalizationObservation(
	verified,
	response,
) {
	if (process.env.NODE_ENV === "production") throw bad();
	return inspectHandoverState(
		verified,
		response,
		"CONFIRMED",
		"FINALIZATION_RECORDED",
	);
}

function inspectHandoverState(
	verified,
	response,
	expectedStatus,
	recordedStatus,
) {
	const request = buildGenerationHandoverTransaction(verified);
	const uncertain = () =>
		Object.freeze({
			remoteState: "UNCERTAIN",
			clean: false,
			admission: false,
			ack: false,
		});
	const results = response?.Responses;
	if (
		response?.$metadata?.httpStatusCode !== 200 ||
		!Array.isArray(results) ||
		results.length !== 3
	)
		return uncertain();
	const [state, oldGeneration, nextGeneration] = results.map(
		(item) => item?.Item,
	);
	if (!state || !oldGeneration || !nextGeneration) return uncertain();
	const { handover: p } = verified;
	const partition = `INSTALL#${p.installationId}#STORE#${p.storeId}`;
	const same = (item, key, type, value) =>
		item?.[key] &&
		Object.keys(item[key]).length === 1 &&
		item[key][type] === value;
	const expectedState = {
		pk: ["S", partition],
		sk: ["S", "STATE"],
		protocol: ["N", "1"],
		installation_id: ["S", p.installationId],
		store_id: ["S", p.storeId],
		generation_id: ["S", p.newGenerationId],
		epoch_id: ["S", p.newEpochId],
		version: ["N", p.newGenesis.version],
		position: ["N", p.newGenesis.position],
		commitment: ["S", p.newGenesis.commitment],
		state: ["S", expectedStatus],
	};
	if (
		Object.keys(state).length !== Object.keys(expectedState).length ||
		Object.entries(expectedState).some(
			([key, [type, value]]) => !same(state, key, type, value),
		)
	)
		return uncertain();
	if (
		!same(oldGeneration, "pk", "S", partition) ||
		!same(oldGeneration, "sk", "S", `GEN#${p.oldGenerationId}`) ||
		!same(oldGeneration, "generation_id", "S", p.oldGenerationId) ||
		!same(oldGeneration, "binding_digest", "S", p.oldBindingDigest)
	)
		return uncertain();
	const expectedGeneration = request.TransactItems[2].Put.Item;
	if (
		Object.keys(nextGeneration).length !==
			Object.keys(expectedGeneration).length ||
		Object.entries(expectedGeneration).some(([key, value]) => {
			const types = Object.keys(value);
			return (
				types.length !== 1 ||
				!same(nextGeneration, key, types[0], value[types[0]])
			);
		})
	)
		return uncertain();
	return Object.freeze({
		remoteState: recordedStatus,
		clean: false,
		admission: false,
		ack: false,
	});
}

// Compare both generation-specific commitments against the same SQLite read
// transaction. This is a candidate continuity check only: caller-provided
// guard and keys do not prove trusted origin, exclusion or physical durability.
export async function verifyGenerationHandoverSnapshots(verified, options) {
	if (
		process.env.NODE_ENV === "production" ||
		!verifiedStatements.has(verified)
	)
		throw bad();
	const o = capturePlainData(options, [
		"db",
		"oldIntegrityKey",
		"newIntegrityKey",
		"oldPolicyVersion",
		"newPolicyVersion",
		"assertFence",
		"maxRows",
		"maxBytes",
	]);
	if (
		Object.keys(o).length !== 8 ||
		!o.db ||
		o.db.isTransaction !== true ||
		typeof o.assertFence !== "function" ||
		!(o.oldIntegrityKey instanceof Uint8Array) ||
		o.oldIntegrityKey.byteLength !== 32 ||
		!(o.newIntegrityKey instanceof Uint8Array) ||
		o.newIntegrityKey.byteLength !== 32 ||
		!id(o.oldPolicyVersion) ||
		!id(o.newPolicyVersion) ||
		!Number.isSafeInteger(o.maxRows) ||
		o.maxRows < 0 ||
		!Number.isSafeInteger(o.maxBytes) ||
		o.maxBytes < 1
	)
		throw bad();
	const p = verified.handover;
	let expectedRevision;
	const revision = () => {
		const changes = o.db
			.prepare("SELECT total_changes() AS changes")
			.get()?.changes;
		const schema = o.db
			.prepare("PRAGMA main.schema_version")
			.get()?.schema_version;
		if (!Number.isSafeInteger(changes) || !Number.isSafeInteger(schema))
			throw bad();
		return `${changes}:${schema}`;
	};
	const fence = () => {
		requireSynchronousGuard(o.assertFence(), "generation handover unavailable");
		if (o.db.isTransaction !== true || process.env.NODE_ENV === "production")
			throw bad();
		if (expectedRevision !== undefined && revision() !== expectedRevision)
			throw bad();
		return true;
	};
	try {
		fence();
		expectedRevision = revision();
		const genesis = generationHandoverGenesisCommitment(p, o.newIntegrityKey);
		if (
			!timingSafeEqual(
				Buffer.from(genesis, "hex"),
				Buffer.from(p.newGenesis.commitment, "hex"),
			)
		)
			throw bad();
		const common = {
			db: o.db,
			installationId: p.installationId,
			storeId: p.storeId,
			assertFence: fence,
			maxRows: o.maxRows,
			maxBytes: o.maxBytes,
		};
		const old = await computeCandidateOrderedSpoolCommitmentAsync({
			...common,
			generationId: p.oldGenerationId,
			epochId: p.oldEpochId,
			policyVersion: o.oldPolicyVersion,
			integrityKey: o.oldIntegrityKey,
		});
		fence();
		const next = await computeCandidateOrderedSpoolCommitmentAsync({
			...common,
			generationId: p.newGenerationId,
			epochId: p.newEpochId,
			policyVersion: o.newPolicyVersion,
			integrityKey: o.newIntegrityKey,
		});
		fence();
		if (
			old.version !== 3 ||
			next.version !== 3 ||
			!timingSafeEqual(
				Buffer.from(old.commitment, "hex"),
				Buffer.from(p.oldHead.snapshot, "hex"),
			) ||
			!timingSafeEqual(
				Buffer.from(next.commitment, "hex"),
				Buffer.from(p.newGenesis.snapshot, "hex"),
			)
		)
			throw bad();
		return Object.freeze({
			snapshotsMatch: true,
			clean: false,
			admission: false,
			ack: false,
		});
	} catch {
		throw bad();
	}
}
