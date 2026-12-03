// Shared V2 binding provenance. Lambda resolves its authenticated observers;
// the host resolves pinned artifacts and its pre-opened witness channel.
// Host identities remain revocable for the lifetime of the dispatch client.
import { createPublicKey, randomBytes } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { loadDlqMediatorBinding } from "./dlq-mediator-binding-loader.mjs";
import { captureSignedWitnessPlan } from "./experimental-signed-witness.mjs";
import { loadMediatorBinding } from "./mediator-binding-loader.mjs";
import {
	assertOperationalV2SignedWitness,
	operationalV2SignedWitnessProvenance,
} from "./operational-v2-signed-witness.mjs";
import { parseStrictJson } from "./strict-json.mjs";

import { assertOperationalV2CoordinatorArtifacts } from "./operational-v2-coordinator-artifact-loader-engine.mjs";
import {
	observeOperationalV2WitnessChannel,
	closeOperationalV2WitnessChannel,
} from "./operational-v2-witness-channel.mjs";
import { verifyOperationalV2WitnessObservation } from "./operational-v2-witness-observation.mjs";

const unavailable = () =>
	new Error("operational v2 unified witness bindings unavailable");
const branded = new WeakMap();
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
const hashPattern = /^[0-9a-f]{64}$/;

function activeLambda() {
	return (
		process.env.NODE_ENV === "production" &&
		typeof process.env.AWS_LAMBDA_FUNCTION_NAME === "string" &&
		process.env.AWS_LAMBDA_FUNCTION_NAME.length > 0
	);
}

function bundleSummary(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16_384)
		throw unavailable();
	let value;
	try {
		value = capturePlainData(
			parseStrictJson(bytes, { maxBytes: 16_384, maxDepth: 24 }),
			bundleFields,
		);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(value).length !== bundleFields.length ||
		!hashPattern.test(value.expectedAnchorDigest ?? "") ||
		!hashPattern.test(value.expectedBindingDigest ?? "") ||
		typeof value.expectedRootVersion !== "string"
	)
		throw unavailable();
	return value;
}

function exactResolution(plan, raw) {
	let result;
	try {
		result = capturePlainData(raw, [
			"operationId",
			"state",
			"winner",
			"head",
			"observation",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
		]);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(result).length !== 11 ||
		result.operationId !== plan.operationId ||
		result.state !== "RESOLVED" ||
		!["PENDING", "BARRIER"].includes(result.winner) ||
		result.production !== false ||
		result.clean !== false ||
		result.admission !== false ||
		result.ack !== false ||
		result.deletePermitted !== false ||
		result.send !== false ||
		result.observation.state.state !== "RESOLVED" ||
		result.observation.state.winner !== result.winner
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

async function closeBoth(mainWitness, dlqWitness) {
	const closed = await Promise.allSettled([
		mainWitness.closeAndWait(),
		dlqWitness.closeAndWait(),
	]);
	if (closed.some((result) => result.status === "rejected"))
		throw unavailable();
}

export async function resolveOperationalV2UnifiedWitnessBindings(options) {
	if (!activeLambda()) throw unavailable();
	let input;
	try {
		input = capturePlainData(options, optionFields);
	} catch {
		throw unavailable();
	}
	if (
		Object.keys(input).length !== optionFields.length ||
		input.mainWitness === input.dlqWitness ||
		typeof input.administrativePublicKeyPem !== "string" ||
		Buffer.byteLength(input.administrativePublicKeyPem) > 4096
	)
		throw unavailable();
	let administrativeKey;
	try {
		administrativeKey = createPublicKey(input.administrativePublicKeyPem);
	} catch {
		throw unavailable();
	}
	if (
		administrativeKey.type !== "public" ||
		administrativeKey.asymmetricKeyType !== "ed25519"
	)
		throw unavailable();
	let mainPlan;
	let dlqPlan;
	let mainWitness;
	let dlqWitness;
	let mainWitnessProvenance;
	let dlqWitnessProvenance;
	try {
		mainPlan = captureSignedWitnessPlan(input.mainPlan);
		dlqPlan = captureSignedWitnessPlan(input.dlqPlan);
		if (mainPlan.kind !== "main" || dlqPlan.kind !== "dlq") throw unavailable();
		mainWitness = assertOperationalV2SignedWitness(input.mainWitness);
		dlqWitness = assertOperationalV2SignedWitness(input.dlqWitness);
		mainWitnessProvenance = operationalV2SignedWitnessProvenance(mainWitness);
		dlqWitnessProvenance = operationalV2SignedWitnessProvenance(dlqWitness);
	} catch {
		throw unavailable();
	}

	let resolved;
	let failure;
	try {
		const [mainResult, dlqResult] = await Promise.all([
			mainWitness.observe(mainPlan.operationId),
			dlqWitness.observe(dlqPlan.operationId),
		]);
		if (!activeLambda()) throw unavailable();
		const mainIdentity = exactResolution(mainPlan, mainResult);
		const dlqIdentity = exactResolution(dlqPlan, dlqResult);
		if (
			mainIdentity.installationId !== dlqIdentity.installationId ||
			mainIdentity.generationId !== dlqIdentity.generationId ||
			mainIdentity.epochId !== dlqIdentity.epochId ||
			mainIdentity.rootVersion !== dlqIdentity.rootVersion ||
			mainIdentity.subjectId !== "main" ||
			!sameTable(mainIdentity, dlqIdentity)
		)
			throw unavailable();
		const mainBundle = bundleSummary(input.mainBundleBytes);
		const dlqBundle = bundleSummary(input.dlqBundleBytes);
		const main = loadMediatorBinding(
			Buffer.from(input.mainBundleBytes),
			pinsFor(
				"main",
				mainIdentity,
				mainBundle,
				input.administrativePublicKeyPem,
			),
		);
		const dlq = loadDlqMediatorBinding(
			Buffer.from(input.dlqBundleBytes),
			pinsFor("dlq", dlqIdentity, dlqBundle, input.administrativePublicKeyPem),
		);
		if (
			tableFields.some(
				(field) =>
					main.envelope.payload.table[field] !== mainIdentity.table[field],
			) ||
			tableFields.some(
				(field) =>
					dlq.envelope.payload.table[field] !== dlqIdentity.table[field],
			) ||
			Reflect.get(main, "binding").installationId !==
				Reflect.get(dlq, "binding").installationId ||
			Reflect.get(main, "binding").generationId !==
				Reflect.get(dlq, "binding").generationId ||
			Reflect.get(main, "binding").epochId !==
				Reflect.get(dlq, "binding").epochId ||
			Reflect.get(main, "binding").rootVersion !==
				Reflect.get(dlq, "binding").rootVersion ||
			Reflect.get(main, "binding").apiId !==
				Reflect.get(dlq, "binding").apiId ||
			Reflect.get(main, "binding").certificateSha256 !==
				Reflect.get(dlq, "binding").certificateSha256
		)
			throw unavailable();
		resolved = Object.freeze({
			status: "CLOSED",
			main,
			dlq,
			witnessPinsDigests: Object.freeze({
				main: mainWitnessProvenance.pinsDigest,
				dlq: dlqWitnessProvenance.pinsDigest,
			}),
			identity: Object.freeze({
				installationId: Reflect.get(main, "binding").installationId,
				generationId: Reflect.get(main, "binding").generationId,
				epochId: Reflect.get(main, "binding").epochId,
				rootVersion: Reflect.get(main, "binding").rootVersion,
				apiId: Reflect.get(main, "binding").apiId,
				certificateSha256: Reflect.get(main, "binding").certificateSha256,
				table: Object.freeze({ ...main.envelope.payload.table }),
			}),
			production: false,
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
		await closeBoth(mainWitness, dlqWitness);
	} catch (error) {
		failure ??= error;
	}
	if (failure || !resolved || !activeLambda()) throw unavailable();
	branded.set(resolved, { kind: "lambda", valid: true });
	return resolved;
}

export function assertOperationalV2Bindings(value, kind) {
	const state = branded.get(value);
	if (!state?.valid || (kind !== undefined && state.kind !== kind))
		throw unavailable();
	try {
		state.revalidate?.();
	} catch {
		state.valid = false;
		throw unavailable();
	}
	return value;
}
export function claimOperationalV2Bindings(value) {
	assertOperationalV2Bindings(value);
	const state = branded.get(value);
	if (state.kind === "host") {
		if (state.claimed) throw unavailable();
		state.claimed = true;
	}
}
export function invalidateOperationalV2Bindings(value) {
	const state = branded.get(value);
	if (state?.kind === "host") state.valid = false;
}

const closedGates = Object.freeze({
	authorityCurrent: false,
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
	productionReady: false,
});

export function createOperationalV2HostSession(artifacts, channel) {
	assertOperationalV2CoordinatorArtifacts(artifacts);
	let bindings;
	let resolutionStarted = false;
	let closed = false;
	let uncertain = false;
	let busy = false;
	let active;
	let lastPair;
	const previous = {};
	const status = () =>
		Object.freeze({
			closed,
			uncertain,
			busy,
			witnessPairObserved: lastPair !== undefined,
			...closedGates,
		});
	const close = async () => {
		closed = true;
		if (bindings) invalidateOperationalV2Bindings(bindings);
		await closeOperationalV2WitnessChannel(channel);
		if (active) await active;
		return status();
	};
	const observe = async () => {
		if (closed || uncertain || busy) throw unavailable();
		busy = true;
		let finish;
		active = new Promise((resolve) => {
			finish = resolve;
		});
		try {
			const pair = {};
			for (const kind of ["main", "dlq"]) {
				if (closed) throw unavailable();
				const selected = artifacts[kind];
				const challenge = randomBytes(32).toString("base64url");
				const raw = await observeOperationalV2WitnessChannel(channel, {
					kind,
					challenge,
					operationId: selected.plan.operationId,
					minimumWitnessVersion:
						previous[kind]?.observation.head.witnessVersion ?? "0",
					expectedRootVersion: selected.plan.pending.rootVersion,
					expectedBindingDigest: selected.plan.pending.bindingDigest,
				});
				if (closed) throw unavailable();
				const verified = verifyOperationalV2WitnessObservation({
					raw,
					publicKey: selected.witnessPublicKey,
					pins: selected.pins,
					plan: selected.plan,
					canonicalPlan: Buffer.from(JSON.stringify(selected.plan)),
					challenge,
					previousObservation: previous[kind]?.observation,
					previousStateBytes: previous[kind]?.stateBytes,
				});
				if (
					verified.observation.state.state !== "RESOLVED" ||
					verified.observation.state.winner !== "PENDING"
				)
					throw unavailable();
				previous[kind] = verified;
				pair[kind] = verified.observation;
			}
			if (closed) throw unavailable();
			lastPair = Object.freeze({ ...pair, ...closedGates });
			return lastPair;
		} catch {
			uncertain = true;
			closed = true;
			await closeOperationalV2WitnessChannel(channel).catch(() => {});
			throw unavailable();
		} finally {
			busy = false;
			finish();
			active = undefined;
		}
	};
	const resolveBindings = async () => {
		if (resolutionStarted || closed || uncertain || busy) throw unavailable();
		resolutionStarted = true;
		try {
			await observe();
			// The supervised FD24 helper lives until runtime shutdown.
			// Each completed observation already drained its backend connection.
			assertOperationalV2CoordinatorArtifacts(artifacts);
			if (closed || uncertain) throw unavailable();
			closed = true;
			const adapt = ({ record, ...metadata }) =>
				Object.freeze(
					Object.fromEntries([
						...Object.entries(metadata),
						["binding", record],
					]),
				);
			const main = adapt(artifacts.main.bound);
			const dlq = adapt(artifacts.dlq.bound);
			bindings = Object.freeze({
				status: "CLOSED",
				main,
				dlq,
				witnessPinsDigests: Object.freeze({
					main: artifacts.main.pinsDigest,
					dlq: artifacts.dlq.pinsDigest,
				}),
				identity: Object.freeze({
					installationId: Reflect.get(main, "binding").installationId,
					generationId: Reflect.get(main, "binding").generationId,
					epochId: Reflect.get(main, "binding").epochId,
					rootVersion: Reflect.get(main, "binding").rootVersion,
					apiId: Reflect.get(main, "binding").apiId,
					certificateSha256: Reflect.get(main, "binding").certificateSha256,
					table: Object.freeze({ ...main.envelope.payload.table }),
				}),
				...closedGates,
			});
			branded.set(bindings, {
				kind: "host",
				valid: true,
				revalidate: () => assertOperationalV2CoordinatorArtifacts(artifacts),
			});
			return bindings;
		} catch {
			uncertain = true;
			await close().catch(() => {});
			throw unavailable();
		}
	};
	return Object.freeze({ artifacts, observe, resolveBindings, close, status });
}
