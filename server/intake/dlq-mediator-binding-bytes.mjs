// Pure DLQ binding bytes: no AWS, HTTP or authority construction.
import { capturePlainData } from "../plain-data.mjs";

const fields = [
	"installationId",
	"generationId",
	"epochId",
	"sessionId",
	"apiId",
	"certificateSha256",
	"anchorDigest",
	"rootVersion",
];
const id = /^[A-Za-z0-9._-]{1,128}$/;
const uuid =
	/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const hash = /^[a-f0-9]{64}$/;

export function dlqMediatorBindingBytes(value) {
	const record = capturePlainData(value, fields);
	if (
		Object.keys(record).length !== fields.length ||
		!["installationId", "generationId", "epochId"].every(
			(k) => typeof record[k] === "string" && id.test(record[k]),
		) ||
		typeof record.sessionId !== "string" ||
		!uuid.test(record.sessionId) ||
		typeof record.apiId !== "string" ||
		!/^[a-z0-9]{5,20}$/.test(record.apiId) ||
		typeof record.certificateSha256 !== "string" ||
		!hash.test(record.certificateSha256) ||
		typeof record.anchorDigest !== "string" ||
		!hash.test(record.anchorDigest) ||
		typeof record.rootVersion !== "string" ||
		!/^(0|[1-9][0-9]{0,19})$/.test(record.rootVersion) ||
		BigInt(record.rootVersion) > (1n << 64n) - 1n
	)
		throw new Error("DLQ mediator binding unavailable");
	return Buffer.from(
		JSON.stringify([
			"posta/dlq-mediator-binding/v1",
			...fields.map((k) => record[k]),
		]),
	);
}
