import {
	constants,
	createPublicKey,
	KeyObject,
	sign,
	timingSafeEqual,
	X509Certificate,
} from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { operationalV2AuthorityRequestSigningBytes } from "./operational-v2-authority-protocol.mjs";

const unavailable = () =>
	new Error("operational v2 mediator signer unavailable");

// Key custody and origin of the selected certificate belong to the protected
// dispatcher bootstrap. This signer proves possession of that exact key only.
export function createOperationalV2MediatorRequestSigner(options) {
	const input = capturePlainData(options, [
		"privateKey",
		"certificatePem",
		"apiId",
	]);
	const { privateKey, certificatePem, apiId } = input;
	if (
		Object.keys(input).length !== 3 ||
		!(privateKey instanceof KeyObject) ||
		privateKey.type !== "private" ||
		privateKey.asymmetricKeyType !== "rsa" ||
		typeof certificatePem !== "string" ||
		Buffer.byteLength(certificatePem) > 16384 ||
		typeof apiId !== "string" ||
		!/^[a-z0-9]{5,20}$/.test(apiId)
	)
		throw unavailable();
	const certificate = new X509Certificate(certificatePem);
	const key = certificate.publicKey;
	const size = key.asymmetricKeyDetails?.modulusLength;
	if (
		key.asymmetricKeyType !== "rsa" ||
		!Number.isSafeInteger(size) ||
		size < 2048 ||
		size > 4096
	)
		throw unavailable();
	const expected = key.export({ type: "spki", format: "der" });
	const supplied = createPublicKey(privateKey).export({
		type: "spki",
		format: "der",
	});
	if (
		expected.length !== supplied.length ||
		!timingSafeEqual(expected, supplied)
	)
		throw unavailable();
	return Object.freeze({
		sign(path, body) {
			const now = Date.now();
			const starts = Date.parse(certificate.validFrom);
			const expires = Date.parse(certificate.validTo);
			if (
				![now, starts, expires].every(Number.isFinite) ||
				now < starts ||
				now >= expires
			)
				throw unavailable();
			const signature = sign(
				"sha256",
				operationalV2AuthorityRequestSigningBytes(apiId, path, body),
				{
					key: privateKey,
					padding: constants.RSA_PKCS1_PSS_PADDING,
					saltLength: 32,
				},
			).toString("base64url");
			return Object.freeze({ "x-posta-signature": signature });
		},
	});
}
