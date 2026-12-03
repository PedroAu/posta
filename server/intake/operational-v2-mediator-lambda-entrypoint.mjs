// Packaged OperationalV2 Lambda entrypoint. The handover credential is an
// immutable package input; it is verified against the packaged administrative
// public key before either witness client is constructed.
import { createHash, createPublicKey, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	assertOperationalAuthorityHandoverClosed,
	verifyOperationalAuthorityHandoverClosed,
} from "./operational-authority-handover-closed-contract.mjs";
import { createOperationalV2MediatorLambdaBootstrap } from "./operational-v2-mediator-lambda-bootstrap.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational v2 mediator entrypoint unavailable");
const packaged = (name, limit) => {
	let bytes;
	try {
		bytes = readFileSync(
			new URL(`./operational-v2-mediator/${name}`, import.meta.url),
		);
	} catch {
		throw unavailable();
	}
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > limit)
		throw unavailable();
	return bytes;
};
function publicKey(pem) {
	try {
		const key = createPublicKey(pem);
		if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
			throw unavailable();
		return key;
	} catch {
		throw unavailable();
	}
}

function loadHandover(bytes, administrativePublicKeyPem) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes: 65_536, maxDepth: 24 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join(",") !==
			"envelope,expectedDigest,protocol,publicKey,version" ||
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2" ||
		!/^[0-9a-f]{64}$/.test(value.expectedDigest ?? "") ||
		typeof value.publicKey !== "string" ||
		!value.envelope ||
		typeof value.envelope !== "object" ||
		Array.isArray(value.envelope)
	) {
		throw unavailable();
	}
	const administrativeKey = publicKey(administrativePublicKeyPem);
	let credentialKey;
	try {
		const der = Buffer.from(value.publicKey, "base64url");
		if (der.length !== 44 || der.toString("base64url") !== value.publicKey)
			throw unavailable();
		credentialKey = createPublicKey({ key: der, format: "der", type: "spki" });
		const expected = administrativeKey.export({ type: "spki", format: "der" });
		if (
			!timingSafeEqual(
				expected,
				credentialKey.export({ type: "spki", format: "der" }),
			)
		)
			throw unavailable();
	} catch {
		throw unavailable();
	}
	try {
		return assertOperationalAuthorityHandoverClosed(
			verifyOperationalAuthorityHandoverClosed({
				envelope: value.envelope,
				publicKey: credentialKey,
				expectedDigest: value.expectedDigest,
			}),
		);
	} catch {
		throw unavailable();
	}
}

function validateHandoverPins(handover, artifacts) {
	let main;
	let dlq;
	try {
		main = parseStrictJson(artifacts.mainBundleBytes, {
			maxBytes: 16_384,
			maxDepth: 24,
		});
		dlq = parseStrictJson(artifacts.dlqBundleBytes, {
			maxBytes: 16_384,
			maxDepth: 24,
		});
	} catch {
		throw unavailable();
	}
	const payload = handover.payload;
	const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
	if (
		payload.newMainWitnessDigest !== digest(artifacts.mainWitnessPinsBytes) ||
		payload.newDlqWitnessDigest !== digest(artifacts.dlqWitnessPinsBytes) ||
		payload.newMainBindingDigest !== main.expectedBindingDigest ||
		payload.newDlqBindingDigest !== dlq.expectedBindingDigest ||
		payload.newMainRootDigest !== main.expectedAnchorDigest ||
		payload.newDlqRootDigest !== dlq.expectedAnchorDigest ||
		payload.newRootVersion !== main.expectedRootVersion ||
		payload.newRootVersion !== dlq.expectedRootVersion
	)
		throw unavailable();
}

function packagedArtifacts() {
	return Object.freeze({
		mainPlanBytes: packaged("main-plan.json", 16_384),
		dlqPlanBytes: packaged("dlq-plan.json", 16_384),
		mainBundleBytes: packaged("main-bundle.json", 16_384),
		dlqBundleBytes: packaged("dlq-bundle.json", 16_384),
		administrativePublicKeyPem: packaged(
			"administrative-public-key.pem",
			4_096,
		).toString("utf8"),
		mainWitnessPublicKeyPem: packaged(
			"main-witness-public-key.pem",
			4_096,
		).toString("utf8"),
		dlqWitnessPublicKeyPem: packaged(
			"dlq-witness-public-key.pem",
			4_096,
		).toString("utf8"),
		mainWitnessPinsBytes: packaged("main-witness-pins.json", 4_096),
		dlqWitnessPinsBytes: packaged("dlq-witness-pins.json", 4_096),
	});
}

function packagedEnvironment() {
	return Object.freeze({
		mainWitnessEndpoint: process.env.POSTA_MAIN_WITNESS_ENDPOINT,
		mainServiceTokenClientId: process.env.POSTA_MAIN_WITNESS_CLIENT_ID,
		mainServiceTokenClientSecret: process.env.POSTA_MAIN_WITNESS_CLIENT_SECRET,
		dlqWitnessEndpoint: process.env.POSTA_DLQ_WITNESS_ENDPOINT,
		dlqServiceTokenClientId: process.env.POSTA_DLQ_WITNESS_CLIENT_ID,
		dlqServiceTokenClientSecret: process.env.POSTA_DLQ_WITNESS_CLIENT_SECRET,
	});
}

let initialization;
let failed = false;
export async function handler(event, context) {
	if (
		failed ||
		process.env.NODE_ENV !== "production" ||
		!process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.POSTA_MEDIATOR_PHASE !== "OperationalV2"
	)
		return { statusCode: 503, body: '{"error":"unavailable"}' };
	try {
		const artifacts = packagedArtifacts();
		const handover = loadHandover(
			packaged("handover.json", 65_536),
			artifacts.administrativePublicKeyPem,
		);
		validateHandoverPins(handover, artifacts);
		initialization ??= createOperationalV2MediatorLambdaBootstrap({
			artifacts,
			environment: packagedEnvironment(),
			verifiedHandover: handover,
			timeoutMs: 5_000,
		});
		return (await initialization).handler(event, context);
	} catch {
		failed = true;
		return { statusCode: 503, body: '{"error":"unavailable"}' };
	}
}
