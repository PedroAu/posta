// Candidate signature format, not a source of trusted keys or monotonic state.
// A separately protected verifier key and independently current rootVersion
// must be supplied by an authenticated administrative authority. A valid
// signature alone cannot detect replay of an old valid anchor or prove fence.
import { createHash, KeyObject, timingSafeEqual, verify } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { captureFreshnessTableAnchor } from "./freshness-table-anchor.mjs";

const id = /^[A-Za-z0-9._-]{1,128}$/;
const max = (1n << 64n) - 1n;
const fields = ["format", "installationId", "storeId", "rootVersion", "table"];

function capturePayload(value) {
	const data = capturePlainData(value, fields);
	if (
		Object.keys(data).length !== fields.length ||
		data.format !== 1 ||
		typeof data.installationId !== "string" ||
		!id.test(data.installationId) ||
		typeof data.storeId !== "string" ||
		!id.test(data.storeId) ||
		typeof data.rootVersion !== "string" ||
		!/^(0|[1-9][0-9]{0,19})$/.test(data.rootVersion) ||
		BigInt(data.rootVersion) > max
	)
		throw new Error("anchor unavailable");
	const table = captureFreshnessTableAnchor(data.table);
	return Object.freeze({
		format: 1,
		installationId: data.installationId,
		storeId: data.storeId,
		rootVersion: data.rootVersion,
		table,
	});
}

export function authorityAnchorSigningBytes(payload) {
	const p = capturePayload(payload);
	return Buffer.from(
		JSON.stringify([
			"posta/freshness-table-anchor/ed25519/v1",
			p.format,
			p.installationId,
			p.storeId,
			p.rootVersion,
			p.table.account,
			p.table.region,
			p.table.tableName,
			p.table.tableId,
		]),
		"utf8",
	);
}

export function verifySignedAuthorityAnchor({
	envelope,
	publicKey,
	expectedInstallationId,
	expectedStoreId,
	expectedRootVersion,
	expectedAnchorDigest,
}) {
	const input = capturePlainData(envelope, ["payload", "signature"]);
	if (
		Object.keys(input).length !== 2 ||
		!(publicKey instanceof KeyObject) ||
		publicKey.type !== "public" ||
		publicKey.asymmetricKeyType !== "ed25519" ||
		typeof input.signature !== "string" ||
		!/^[A-Za-z0-9_-]{86}$/.test(input.signature)
	)
		throw new Error("anchor unavailable");
	const signature = Buffer.from(input.signature, "base64url");
	if (
		signature.length !== 64 ||
		signature.toString("base64url") !== input.signature
	)
		throw new Error("anchor unavailable");
	const payload = capturePayload(input.payload);
	if (
		typeof expectedAnchorDigest !== "string" ||
		!/^[a-f0-9]{64}$/.test(expectedAnchorDigest)
	)
		throw new Error("anchor unavailable");
	const bytes = authorityAnchorSigningBytes(payload);
	const actualDigest = createHash("sha256").update(bytes).digest();
	if (
		payload.installationId !== expectedInstallationId ||
		payload.storeId !== expectedStoreId ||
		payload.rootVersion !== expectedRootVersion ||
		!timingSafeEqual(actualDigest, Buffer.from(expectedAnchorDigest, "hex")) ||
		!verify(null, bytes, publicKey, signature)
	)
		throw new Error("anchor unavailable");
	return Object.freeze({
		table: payload.table,
		clean: false,
		admission: false,
		ack: false,
	});
}
