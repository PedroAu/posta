// CLOSED coordinator composition. It binds the writable spool context to the
// authority-broker client without issuing any operation. The only exposed work
// is status and orderly close; all operational gates remain false.
import {
	consumeOperationalWritableCoordinatorContext,
	loadOperationalWritableCoordinatorContext,
} from "./operational-writable-coordinator-context.mjs";
import { createOperationalAuthorityBrokerClient } from "./operational-authority-broker-client.mjs";

const unavailable = () =>
	new Error("operational coordinator authority composition unavailable");
const compositions = new WeakMap();

const falseGates = Object.freeze({
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	productionReady: false,
});

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

function validateComponent(component, methods) {
	if (!component || typeof component !== "object") throw unavailable();
	for (const method of methods) {
		if (typeof component[method] !== "function") throw unavailable();
	}
}

function snapshot(state) {
	let contextStatus;
	let brokerStatus;
	try {
		contextStatus = state.context.status();
		brokerStatus = state.broker.status();
	} catch {
		state.uncertain = true;
		contextStatus = Object.freeze({ closed: true, uncertain: true });
		brokerStatus = Object.freeze({ closed: true, uncertain: true });
	}
	state.uncertain =
		state.uncertain ||
		contextStatus.uncertain === true ||
		brokerStatus.uncertain === true;
	return Object.freeze({
		phase: state.uncertain
			? "OPERATIONAL_COORDINATOR_AUTHORITY_CLOSED_UNCERTAIN"
			: state.closed
				? "OPERATIONAL_COORDINATOR_AUTHORITY_CLOSED_STOPPED"
				: "OPERATIONAL_COORDINATOR_AUTHORITY_CLOSED",
		contextClosed: contextStatus.closed === true,
		contextUncertain: contextStatus.uncertain === true,
		brokerClosed: brokerStatus.closed === true,
		brokerUncertain: brokerStatus.uncertain === true,
		brokerPending: brokerStatus.pending ?? 0,
		closed: state.closed,
		uncertain: state.uncertain,
		reconciliationRequired: true,
		operationsIssued: false,
		reservePermitted: false,
		confirmPermitted: false,
		cancelPermitted: false,
		...falseGates,
	});
}

function compose(context, broker) {
	validateComponent(context, ["status", "close"]);
	validateComponent(broker, ["status", "closeAndWait"]);
	const composition = Object.freeze({
		status() {
			const state = compositions.get(composition);
			if (!state) throw unavailable();
			return snapshot(state);
		},
		async closeAndWait() {
			const state = compositions.get(composition);
			if (!state) throw unavailable();
			if (state.closePromise) return state.closePromise;
			state.closed = true;
			state.closePromise = (async () => {
				const results = await Promise.allSettled([
					state.broker.closeAndWait(),
					Promise.resolve().then(() => state.context.close()),
				]);
				state.uncertain =
					state.uncertain ||
					results.some((result) => result.status === "rejected");
				const value = snapshot(state);
				return value;
			})();
			return state.closePromise;
		},
	});
	compositions.set(composition, {
		context,
		broker,
		closed: false,
		uncertain: false,
		closePromise: undefined,
	});
	return composition;
}

export async function createOperationalCoordinatorAuthorityClosed(...args) {
	if (args.length !== 0) throw unavailable();
	let context;
	let broker;
	try {
		const capability = await loadOperationalWritableCoordinatorContext();
		context = consumeOperationalWritableCoordinatorContext(capability);
		broker = createOperationalAuthorityBrokerClient();
		return compose(context, broker);
	} catch {
		try {
			await broker?.closeAndWait();
		} catch {}
		try {
			context?.close();
		} catch {}
		throw unavailable();
	}
}

// Test-only constructor for the lifecycle contract. It never reaches the
// production surface and accepts only already-created CLOSED components.
export function createOperationalCoordinatorAuthorityClosedFixture(
	input,
	...extra
) {
	assertFixtureEnvironment();
	if (
		extra.length !== 0 ||
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		Object.keys(input).sort().join(",") !== "broker,context"
	)
		throw unavailable();
	return compose(input.context, input.broker);
}
