// Explicit OperationalV2 Lambda entrypoint. This module is intentionally
// separate from the legacy CLOSED package: importing it pulls the DynamoDB
// runtime, while the legacy entrypoint remains read-only and 503-only.
import { createPublicKey, timingSafeEqual } from "node:crypto";
import { assertOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";
import { createOperationalV2MediatorRuntime } from "./operational-v2-mediator-runtime.mjs";
import { createOperationalV2SignedWitness } from "./operational-v2-signed-witness.mjs";
import { resolveOperationalV2UnifiedWitnessBindings } from "./operational-v2-unified-witness-bindings.mjs";
import { createOperationalV2WitnessObserverClient } from "./operational-v2-witness-observer-client.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational v2 mediator bootstrap unavailable");
const artifactFields = [
	"mainPlanBytes",
	"dlqPlanBytes",
	"mainBundleBytes",
	"dlqBundleBytes",
	"administrativePublicKeyPem",
	"mainWitnessPublicKeyPem",
	"dlqWitnessPublicKeyPem",
	"mainWitnessPinsBytes",
	"dlqWitnessPinsBytes",
];
const environmentFields = [
	"mainWitnessEndpoint",
	"mainServiceTokenClientId",
	"mainServiceTokenClientSecret",
	"dlqWitnessEndpoint",
	"dlqServiceTokenClientId",
	"dlqServiceTokenClientSecret",
];
const pinFields = [
	"authorityDomainId",
	"objectId",
	"witnessId",
	"observerKeyId",
];
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const MAX_TIMEOUT_MS = 25_000;

function exact(value, fields) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join(",") !== [...fields].sort().join(",")
	)
		throw unavailable();
	return value;
}

function publicKey(pem) {
	if (
		typeof pem !== "string" ||
		Buffer.byteLength(pem) < 1 ||
		Buffer.byteLength(pem) > 4096
	)
		throw unavailable();
	const key = createPublicKey(pem);
	if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
		throw unavailable();
	return key;
}

function jsonArtifact(bytes, maxDepth = 24) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16_384)
		throw unavailable();
	return parseStrictJson(Buffer.from(bytes), { maxBytes: 16_384, maxDepth });
}

function pins(bytes) {
	const value = exact(jsonArtifact(bytes, 4), pinFields);
	if (
		!idPattern.test(value.authorityDomainId ?? "") ||
		!idPattern.test(value.objectId ?? "") ||
		!idPattern.test(value.witnessId ?? "") ||
		!hashPattern.test(value.observerKeyId ?? "")
	)
		throw unavailable();
	return Object.freeze({ ...value });
}

function samePublicKey(left, right) {
	const a = left.export({ type: "spki", format: "der" });
	const b = right.export({ type: "spki", format: "der" });
	return a.length === b.length && timingSafeEqual(a, b);
}

function activeLambda() {
	return (
		process.env.NODE_ENV === "production" &&
		typeof process.env.AWS_LAMBDA_FUNCTION_NAME === "string" &&
		process.env.AWS_LAMBDA_FUNCTION_NAME.length > 0
	);
}

async function resolveBindings(artifacts, environment) {
	const mainPlan = jsonArtifact(artifacts.mainPlanBytes);
	const dlqPlan = jsonArtifact(artifacts.dlqPlanBytes);
	const mainPins = pins(artifacts.mainWitnessPinsBytes);
	const dlqPins = pins(artifacts.dlqWitnessPinsBytes);
	if (
		mainPins.objectId === dlqPins.objectId ||
		mainPins.witnessId === dlqPins.witnessId ||
		mainPins.observerKeyId === dlqPins.observerKeyId
	)
		throw unavailable();
	const administrativeKey = publicKey(artifacts.administrativePublicKeyPem);
	const mainWitnessKey = publicKey(artifacts.mainWitnessPublicKeyPem);
	const dlqWitnessKey = publicKey(artifacts.dlqWitnessPublicKeyPem);
	if (
		samePublicKey(administrativeKey, mainWitnessKey) ||
		samePublicKey(administrativeKey, dlqWitnessKey) ||
		samePublicKey(mainWitnessKey, dlqWitnessKey)
	)
		throw unavailable();
	const mainClient = createOperationalV2WitnessObserverClient({
		endpoint: environment.mainWitnessEndpoint,
		serviceTokenClientId: environment.mainServiceTokenClientId,
		serviceTokenClientSecret: environment.mainServiceTokenClientSecret,
		timeoutMs: 5_000,
		maxResponseBytes: 16_384,
	});
	const dlqClient = createOperationalV2WitnessObserverClient({
		endpoint: environment.dlqWitnessEndpoint,
		serviceTokenClientId: environment.dlqServiceTokenClientId,
		serviceTokenClientSecret: environment.dlqServiceTokenClientSecret,
		timeoutMs: 5_000,
		maxResponseBytes: 16_384,
	});
	const mainWitness = createOperationalV2SignedWitness({
		plan: mainPlan,
		publicKey: mainWitnessKey,
		pinsBytes: Buffer.from(artifacts.mainWitnessPinsBytes),
		...mainPins,
		observerClient: mainClient,
		timeoutMs: 6_000,
	});
	const dlqWitness = createOperationalV2SignedWitness({
		plan: dlqPlan,
		publicKey: dlqWitnessKey,
		pinsBytes: Buffer.from(artifacts.dlqWitnessPinsBytes),
		...dlqPins,
		observerClient: dlqClient,
		timeoutMs: 6_000,
	});
	let result;
	let failure;
	try {
		result = await resolveOperationalV2UnifiedWitnessBindings({
			mainPlan,
			dlqPlan,
			mainWitness,
			dlqWitness,
			mainBundleBytes: Buffer.from(artifacts.mainBundleBytes),
			dlqBundleBytes: Buffer.from(artifacts.dlqBundleBytes),
			administrativePublicKeyPem: artifacts.administrativePublicKeyPem,
		});
	} catch (error) {
		failure = error;
	} finally {
		const settled = await Promise.allSettled([
			mainWitness.closeAndWait(),
			dlqWitness.closeAndWait(),
			mainClient.closeAndWait(),
			dlqClient.closeAndWait(),
		]);
		if (settled.some((item) => item.status === "rejected"))
			failure ??= unavailable();
	}
	if (failure || !result) throw failure ?? unavailable();
	return result;
}

export async function createOperationalV2MediatorLambdaBootstrap(options) {
	if (!activeLambda()) throw unavailable();
	const input = exact(options, [
		"artifacts",
		"environment",
		"verifiedHandover",
		"timeoutMs",
	]);
	const handover = assertOperationalAuthorityHandoverClosed(
		input.verifiedHandover,
	);
	if (
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > MAX_TIMEOUT_MS
	)
		throw unavailable();
	const artifacts = exact(input.artifacts, artifactFields);
	const environment = exact(input.environment, environmentFields);
	if (
		environment.mainWitnessEndpoint === environment.dlqWitnessEndpoint ||
		environment.mainServiceTokenClientId ===
			environment.dlqServiceTokenClientId ||
		environment.mainServiceTokenClientSecret ===
			environment.dlqServiceTokenClientSecret
	)
		throw unavailable();
	try {
		const bindings = await resolveBindings(artifacts, environment);
		const runtime = createOperationalV2MediatorRuntime({
			bindings,
			verifiedHandover: handover,
			timeoutMs: input.timeoutMs,
		});
		let disposed = false;
		return Object.freeze({
			async handler(event, context) {
				if (disposed)
					return { statusCode: 503, body: '{"error":"unavailable"}' };
				return runtime.handleWithDeadline(event, context);
			},
			status() {
				return Object.freeze({
					phase: "OperationalV2",
					identity: bindings.identity,
					production: false,
					productionReady: false,
					...runtime.status(),
				});
			},
			async closeAndWait() {
				disposed = true;
				return runtime.closeAndWait();
			},
		});
	} catch (error) {
		throw new Error("operational v2 mediator bootstrap unavailable", {
			cause: error,
		});
	}
}
