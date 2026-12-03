// Production-Lambda-only verifier for the v2 read-only administrative witness.
// It authenticates the complete observation and preserves an in-memory
// monotonic floor for the lifetime of one cold start. It opens no Posta gate.
import { createHash, KeyObject, randomBytes } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { verifyOperationalV2WitnessObservation } from "./operational-v2-witness-observation.mjs";
import { captureSignedWitnessPlan } from "./experimental-signed-witness.mjs";
import { assertOperationalV2WitnessObserverClient } from "./operational-v2-witness-observer-client.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational v2 signed witness unavailable");
const branded = new WeakSet();
const provenance = new WeakMap();
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const pinFields = [
	"authorityDomainId",
	"objectId",
	"witnessId",
	"observerKeyId",
];
function activeLambda() {
	return (
		process.env.NODE_ENV === "production" &&
		typeof process.env.AWS_LAMBDA_FUNCTION_NAME === "string" &&
		process.env.AWS_LAMBDA_FUNCTION_NAME.length > 0
	);
}

function resultFor(observation) {
	return Object.freeze({
		operationId: observation.operationId,
		state: observation.state.state,
		winner: observation.state.winner,
		head: observation.head,
		observation,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
}

function witnessPins(bytes, expected) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 4096)
		throw unavailable();
	const copy = Buffer.from(bytes);
	let value;
	try {
		value = capturePlainData(
			parseStrictJson(copy, { maxBytes: 4096, maxDepth: 4 }),
			pinFields,
		);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(value).length !== pinFields.length ||
		pinFields.some((field) => value[field] !== expected[field])
	)
		throw unavailable();
	return Object.freeze({
		pinsDigest: createHash("sha256").update(copy).digest("hex"),
	});
}

export function createOperationalV2SignedWitness(options) {
	let input;
	try {
		input = capturePlainData(options, [
			"plan",
			"publicKey",
			"pinsBytes",
			"authorityDomainId",
			"objectId",
			"witnessId",
			"observerKeyId",
			"observerClient",
			"timeoutMs",
		]);
	} catch {
		throw unavailable();
	}
	if (
		!activeLambda() ||
		Object.keys(input).length !== 9 ||
		!(input.publicKey instanceof KeyObject) ||
		input.publicKey.type !== "public" ||
		input.publicKey.asymmetricKeyType !== "ed25519" ||
		!idPattern.test(input.authorityDomainId ?? "") ||
		!idPattern.test(input.objectId ?? "") ||
		!idPattern.test(input.witnessId ?? "") ||
		!hashPattern.test(input.observerKeyId ?? "") ||
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > 10_000
	)
		throw unavailable();
	const witnessProvenance = witnessPins(input.pinsBytes, input);
	const plan = captureSignedWitnessPlan(input.plan);
	const canonicalPlan = Buffer.from(JSON.stringify(plan));
	const observer = assertOperationalV2WitnessObserverClient(
		input.observerClient,
	);
	const seenChallenges = new Set();
	let closed = false;
	let busy = false;
	let uncertain = false;
	let previousObservation;
	let previousStateBytes;
	let controller;
	let active;

	const witness = Object.freeze({
		async observe(operationId) {
			if (!activeLambda() || closed || busy || operationId !== plan.operationId)
				throw unavailable();
			const challenge = randomBytes(32).toString("base64url");
			if (seenChallenges.has(challenge)) throw unavailable();
			seenChallenges.add(challenge);
			busy = true;
			controller = new AbortController();
			let finish;
			active = new Promise((resolve) => {
				finish = resolve;
			});
			const request = Object.freeze({
				format: 1,
				request: "observe",
				challenge,
				operationId: plan.operationId,
				kind: plan.kind,
				winner: null,
				minimumWitnessVersion: previousObservation?.head.witnessVersion ?? "0",
				expectedRootVersion: plan.pending.rootVersion,
				expectedBindingDigest: plan.pending.bindingDigest,
			});
			const timer = setTimeout(() => controller.abort(), input.timeoutMs);
			try {
				const raw = await observer.observe(request, {
					signal: controller.signal,
				});
				const { observation, stateBytes } =
					verifyOperationalV2WitnessObservation({
						raw,
						publicKey: input.publicKey,
						pins: input,
						plan,
						canonicalPlan,
						challenge,
						previousObservation,
						previousStateBytes,
					});
				if (!activeLambda() || closed || controller.signal.aborted)
					throw unavailable();
				previousObservation = observation;
				previousStateBytes = stateBytes;
				uncertain = false;
				return resultFor(observation);
			} catch {
				uncertain = true;
				controller.abort();
				throw unavailable();
			} finally {
				clearTimeout(timer);
				busy = false;
				controller = undefined;
				finish();
				active = undefined;
			}
		},
		status: () =>
			Object.freeze({
				closed,
				busy,
				uncertain,
				witnessVersion: previousObservation?.head.witnessVersion ?? null,
				monotonicFloorDurable: false,
				production: false,
				clean: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			}),
		async closeAndWait() {
			closed = true;
			controller?.abort();
			if (active) await active;
			await observer.closeAndWait();
			return this.status();
		},
	});
	branded.add(witness);
	provenance.set(witness, witnessProvenance);
	return witness;
}

export function assertOperationalV2SignedWitness(value) {
	if (!branded.has(value)) throw unavailable();
	return value;
}

export function operationalV2SignedWitnessProvenance(value) {
	assertOperationalV2SignedWitness(value);
	const valueProvenance = provenance.get(value);
	if (!valueProvenance) throw unavailable();
	return valueProvenance;
}
