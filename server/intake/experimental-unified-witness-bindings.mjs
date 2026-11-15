// Laboratory resolver for the dual-witness decision in ADR-018. It accepts
// only branded signed-witness capabilities, requires both administrative
// transitions to be RESOLVED, and then verifies the selected main and DLQ
// bundles with the common offline administrative public key. It never creates
// witness state, reaches AWS, grants admission or runs in production/Lambda.
import { createPublicKey } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { loadDlqMediatorBinding } from "./dlq-mediator-binding-loader.mjs";
import {
	assertExperimentalSignedWitness,
	assertOperationalSignedWitness,
	captureSignedWitnessPlan,
} from "./experimental-signed-witness.mjs";
import { loadMediatorBinding } from "./mediator-binding-loader.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const optionFields = [
	"mainPlan",
	"dlqPlan",
	"mainWitness",
	"dlqWitness",
	"mainBundleBytes",
	"dlqBundleBytes",
	"administrativePublicKeyPem",
];
const bundleFields = [
	"envelope",
	"binding",
	"bindingSignature",
	"expectedAnchorDigest",
	"expectedBindingDigest",
	"expectedRootVersion",
	"publicKeyPem",
];
const tableFields = ["account", "region", "tableName", "tableId"];
const hash = /^[0-9a-f]{64}$/;
const unavailable = () => new Error("unified witness bindings unavailable");
const operationalBindings = new WeakSet();

function activeLaboratory() {
	return (
		process.env.NODE_ENV === "test" && !process.env.AWS_LAMBDA_FUNCTION_NAME
	);
}

function activeOperational() {
	return (
		process.env.NODE_ENV === "production" &&
		Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME)
	);
}

function bundleSummary(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16384) {
		throw unavailable();
	}
	let value;
	try {
		value = capturePlainData(
			parseStrictJson(bytes, { maxBytes: 16384 }),
			bundleFields,
		);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(value).length !== bundleFields.length ||
		bundleFields.some((field) => !Object.hasOwn(value, field)) ||
		!hash.test(value.expectedAnchorDigest ?? "") ||
		!hash.test(value.expectedBindingDigest ?? "") ||
		typeof value.expectedRootVersion !== "string"
	)
		throw unavailable();
	return value;
}

function exactResolution(plan, value) {
	let result;
	try {
		result = capturePlainData(value, [
			"operationId",
			"state",
			"winner",
			"clean",
			"admission",
			"ack",
			"send",
		]);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(result).length !== 7 ||
		result.operationId !== plan.operationId ||
		result.state !== "RESOLVED" ||
		!["PENDING", "BARRIER"].includes(result.winner) ||
		result.clean !== false ||
		result.admission !== false ||
		result.ack !== false ||
		result.send !== false
	)
		throw unavailable();
	return result.winner === "PENDING" ? plan.pending : plan.barrier;
}

function sameTable(left, right) {
	return tableFields.every((field) => left.table[field] === right.table[field]);
}

function pinsFor(kind, identity, bundle, publicKeyPem) {
	if (
		bundle.expectedRootVersion !== identity.rootVersion ||
		bundle.expectedBindingDigest !== identity.bindingDigest
	)
		throw unavailable();
	const common = {
		publicKeyPem,
		rootVersion: identity.rootVersion,
		anchorDigest: bundle.expectedAnchorDigest,
		bindingDigest: identity.bindingDigest,
		installationId: identity.installationId,
		generationId: identity.generationId,
		epochId: identity.epochId,
	};
	return Object.freeze(
		kind === "main"
			? { ...common, storeId: identity.subjectId }
			: { ...common, sessionId: identity.subjectId },
	);
}

async function closeWitnesses(mainWitness, dlqWitness) {
	const results = await Promise.allSettled([
		mainWitness.closeAndWait(),
		dlqWitness.closeAndWait(),
	]);
	if (results.some((result) => result.status === "rejected"))
		throw unavailable();
}

export async function resolveExperimentalUnifiedWitnessBindings(options) {
	return resolveUnifiedWitnessBindings(
		options,
		activeLaboratory,
		assertExperimentalSignedWitness,
	);
}

export async function resolveOperationalUnifiedWitnessBindings(options) {
	const resolved = await resolveUnifiedWitnessBindings(
		options,
		activeOperational,
		assertOperationalSignedWitness,
	);
	operationalBindings.add(resolved);
	return resolved;
}

export function assertOperationalUnifiedWitnessBindings(value) {
	if (!operationalBindings.has(value)) throw unavailable();
	return value;
}

async function resolveUnifiedWitnessBindings(options, runtimeAllowed, assertWitness) {
	if (!runtimeAllowed()) throw unavailable();
	let input;
	try {
		input = capturePlainData(options, optionFields);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(input).length !== optionFields.length ||
		optionFields.some((field) => !Object.hasOwn(input, field)) ||
		input.mainWitness === input.dlqWitness ||
		typeof input.administrativePublicKeyPem !== "string" ||
		Buffer.byteLength(input.administrativePublicKeyPem) > 4096
	)
		throw unavailable();
	let publicKey;
	try {
		publicKey = createPublicKey(input.administrativePublicKeyPem);
	} catch {
		throw unavailable();
	}
	if (
		publicKey.type !== "public" ||
		publicKey.asymmetricKeyType !== "ed25519"
	) {
		throw unavailable();
	}
	let mainPlan;
	let dlqPlan;
	let mainWitness;
	let dlqWitness;
	try {
		mainPlan = captureSignedWitnessPlan(input.mainPlan);
		dlqPlan = captureSignedWitnessPlan(input.dlqPlan);
		if (mainPlan.kind !== "main" || dlqPlan.kind !== "dlq") throw unavailable();
		mainWitness = assertWitness(input.mainWitness);
		dlqWitness = assertWitness(input.dlqWitness);
	} catch {
		throw unavailable();
	}

	let resolved;
	let failure;
	try {
		const [mainObservation, dlqObservation] = await Promise.all([
			mainWitness.observe(mainPlan.operationId),
			dlqWitness.observe(dlqPlan.operationId),
		]);
		if (!runtimeAllowed()) throw unavailable();
		const mainIdentity = exactResolution(mainPlan, mainObservation);
		const dlqIdentity = exactResolution(dlqPlan, dlqObservation);
		if (
			mainIdentity.installationId !== dlqIdentity.installationId ||
			mainIdentity.generationId !== dlqIdentity.generationId ||
			mainIdentity.epochId !== dlqIdentity.epochId ||
			mainIdentity.rootVersion !== dlqIdentity.rootVersion ||
			mainIdentity.subjectId !== "main" ||
			!sameTable(mainIdentity, dlqIdentity)
		) {
			throw unavailable();
		}
		const mainBundle = bundleSummary(input.mainBundleBytes);
		const dlqBundle = bundleSummary(input.dlqBundleBytes);
		const mainPins = pinsFor(
			"main",
			mainIdentity,
			mainBundle,
			input.administrativePublicKeyPem,
		);
		const dlqPins = pinsFor(
			"dlq",
			dlqIdentity,
			dlqBundle,
			input.administrativePublicKeyPem,
		);
		const main = loadMediatorBinding(
			Buffer.from(input.mainBundleBytes),
			mainPins,
		);
		const dlq = loadDlqMediatorBinding(
			Buffer.from(input.dlqBundleBytes),
			dlqPins,
		);
		if (
			main.identity.table !== mainIdentity.table.tableName ||
			tableFields.some(
				(field) =>
					main.envelope.payload.table[field] !== mainIdentity.table[field],
			) ||
			tableFields.some(
				(field) =>
					dlq.envelope.payload.table[field] !== dlqIdentity.table[field],
			)
		) {
			throw unavailable();
		}
		resolved = Object.freeze({
			main,
			dlq,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		});
	} catch (error) {
		failure = error;
	}
	try {
		await closeWitnesses(mainWitness, dlqWitness);
	} catch (error) {
		failure ??= error;
	}
	if (failure || !resolved || !runtimeAllowed()) throw unavailable();
	return resolved;
}
