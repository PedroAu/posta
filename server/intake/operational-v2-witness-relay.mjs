// Observer-side routing core. Only trusted bootstrap supplies plans and
// transports; the coordinator can supply neither endpoints nor credentials.
// This module does not verify signatures or create authority capabilities.
import { capturePlainData } from "../plain-data.mjs";
import { captureSignedWitnessPlan } from "./experimental-signed-witness.mjs";
import {
	captureWitnessChannelRequest,
	captureWitnessChannelResponse,
	witnessRequestForObservation,
	WITNESS_CHANNEL_PROTOCOL,
} from "./operational-v2-witness-channel-protocol.mjs";

const unavailable = () => new Error("witness observation relay unavailable");
const closedGates = Object.freeze({
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
});

export function createOperationalV2WitnessRelay(options) {
	const input = capturePlainData(options, [
		"mainPlan",
		"dlqPlan",
		"mainObserver",
		"dlqObserver",
		"timeoutMs",
	]);
	if (
		Object.keys(input).length !== 5 ||
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > 10_000 ||
		input.mainObserver === input.dlqObserver
	)
		throw unavailable();
	const plans = {
		main: captureSignedWitnessPlan(input.mainPlan),
		dlq: captureSignedWitnessPlan(input.dlqPlan),
	};
	const observers = { main: input.mainObserver, dlq: input.dlqObserver };
	for (const kind of ["main", "dlq"]) {
		if (
			plans[kind].kind !== kind ||
			typeof observers[kind]?.observe !== "function" ||
			typeof observers[kind]?.closeAndWait !== "function"
		)
			throw unavailable();
	}
	let sequence = 0n;
	let busy = false;
	let closed = false;
	let uncertain = false;
	let controller;
	let active;
	let closePromise;
	const challenges = new Set();

	function close() {
		closed = true;
		controller?.abort();
		closePromise ??= Promise.allSettled(
			Object.values(observers).map(async (observer) => observer.closeAndWait()),
		);
		return closePromise;
	}

	return Object.freeze({
		async observe(raw) {
			if (closed || busy) throw unavailable();
			let request;
			try {
				request = captureWitnessChannelRequest(raw);
				const plan = plans[request.kind];
				if (
					BigInt(request.id) !== sequence + 1n ||
					challenges.has(request.challenge) ||
					request.operationId !== plan.operationId ||
					request.expectedRootVersion !== plan.pending.rootVersion ||
					request.expectedBindingDigest !== plan.pending.bindingDigest
				)
					throw unavailable();
			} catch {
				uncertain = true;
				void close();
				throw unavailable();
			}
			sequence = BigInt(request.id);
			challenges.add(request.challenge);
			busy = true;
			let finish;
			active = new Promise((resolve) => {
				finish = resolve;
			});
			controller = new AbortController();
			const signal = controller.signal;
			let timer;
			let abort;
			const interrupted = new Promise((_, reject) => {
				abort = () => reject(unavailable());
				signal.addEventListener("abort", abort, { once: true });
				timer = setTimeout(() => controller?.abort(), input.timeoutMs);
			});
			try {
				const signedObservation = await Promise.race([
					interrupted,
					Promise.resolve().then(() =>
						observers[request.kind].observe(
							witnessRequestForObservation(request),
							{ signal },
						),
					),
				]);
				if (closed || signal.aborted) throw unavailable();
				return captureWitnessChannelResponse(
					{
						protocol: WITNESS_CHANNEL_PROTOCOL,
						id: request.id,
						op: "observe",
						kind: request.kind,
						signedObservation,
					},
					request,
				);
			} catch {
				uncertain = true;
				void close();
				throw unavailable();
			} finally {
				clearTimeout(timer);
				signal.removeEventListener("abort", abort);
				controller?.abort();
				controller = undefined;
				busy = false;
				finish();
				active = undefined;
			}
		},
		status: () =>
			Object.freeze({
				closed,
				busy,
				uncertain,
				lastSequence: String(sequence),
				...closedGates,
			}),
		async closeAndWait() {
			const results = await close();
			if (active) await active;
			if (results.some((result) => result.status === "rejected"))
				uncertain = true;
			return Object.freeze({ closed, busy, uncertain, ...closedGates });
		},
	});
}
