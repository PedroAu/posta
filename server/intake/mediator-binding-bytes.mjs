// Pure binding canonicalization leaf. Keep this module free of authority,
// DynamoDB and HTTP imports so journal verification can reuse provenance
// bytes without pulling the mediator transport graph into the coordinator.
import { capturePlainData } from "../plain-data.mjs";

const keys = [
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"apiId",
	"certificateSha256",
	"anchorDigest",
	"rootVersion",
];
const id = /^[A-Za-z0-9._-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;

export function mediatorBindingBytes(record) {
	const value = capturePlainData(record, keys);
	if (
		Object.keys(value).length !== keys.length ||
		!["installationId", "storeId", "generationId", "epochId"].every(
			(field) => typeof value[field] === "string" && id.test(value[field]),
		) ||
		typeof value.apiId !== "string" ||
		!/^[a-z0-9]{5,20}$/.test(value.apiId) ||
		typeof value.certificateSha256 !== "string" ||
		!hash.test(value.certificateSha256) ||
		typeof value.anchorDigest !== "string" ||
		!hash.test(value.anchorDigest) ||
		typeof value.rootVersion !== "string" ||
		!/^(0|[1-9][0-9]{0,19})$/.test(value.rootVersion) ||
		BigInt(value.rootVersion) > (1n << 64n) - 1n
	)
		throw new Error("mediator binding unavailable");
	return Buffer.from(
		JSON.stringify([
			"posta/mediator-binding/v1",
			...keys.map((key) => value[key]),
		]),
	);
}
