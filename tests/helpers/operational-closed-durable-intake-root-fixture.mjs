// Test-only composition for the still-unavailable operational intake root.
// It proves preservation behavior without placing a configurable engine in the
// production artifact and without treating a shape-compatible recovery object
// as authenticated recovery or source/replay coverage.
import { types } from "node:util";
import { createDurableSnsIngress } from "../../server/intake/durable-sns-ingress.mjs";
import { createDurableSqsPreservingConsumer } from "../../server/intake/durable-sqs-preserving-consumer.mjs";
import { capturePlainData } from "../../server/plain-data.mjs";

const unavailable = () =>
	new Error("operational closed durable intake root unavailable");
const recoveryFixtures = new WeakMap();
const falseGates = Object.freeze({
	iamPrincipalVerified: false,
	credentialSourceVerified: false,
	physicalTableBound: false,
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	recoveryPermitted: false,
	activationPermitted: false,
	clean: false,
	admission: false,
	httpAcknowledgementPermitted: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	production: false,
	productionReady: false,
});

function environmentCurrent() {
	return (
		process.env.NODE_ENV === "test" &&
		process.env.POSTA_TEST_SLICE === "1" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME
	);
}

function assertEnvironment() {
	if (!environmentCurrent()) throw unavailable();
}

function dependency(value, methods) {
	if (!value || typeof value !== "object" || types.isProxy(value)) {
		throw unavailable();
	}
	for (const method of methods) {
		const descriptor = Object.getOwnPropertyDescriptor(value, method);
		if (
			!descriptor ||
			!("value" in descriptor) ||
			typeof descriptor.value !== "function"
		) {
			throw unavailable();
		}
	}
}

function inspectRecoveryFixture(capability) {
	const state = recoveryFixtures.get(capability);
	if (!state) throw unavailable();
	state.inspections += 1;
	if (
		!state.available ||
		(state.failAtInspection !== undefined &&
			state.inspections >= state.failAtInspection)
	) {
		throw unavailable();
	}
	// This is deliberately not a Recovery V2 claim or an authenticated
	// snapshot. It only keeps the preservation tests closed and observable.
	return false;
}

function closedResult(result) {
	if (
		result?.status === "empty" &&
		result.clean === false &&
		result.deletePermitted === false &&
		Reflect.ownKeys(result).length === 3
	) {
		return Object.freeze({
			status: "empty",
			persistenceConfirmed: false,
			reconciliationRequired: true,
			recoveryFixtureUnverified: true,
			recoveryAuthenticated: false,
			sourceCoverageVerified: false,
			replayCoverageVerified: false,
			...falseGates,
		});
	}
	if (
		(result?.status === "persisted" || result?.status === "duplicate") &&
		result.persistenceConfirmed === true &&
		result.authorityAndFenceConfirmedAtCommit === true &&
		result.authorityAndFenceCurrent === false &&
		result.recoveryValidated === false &&
		result.disposition === "preserved" &&
		result.clean === false &&
		result.deletePermitted === false &&
		Reflect.ownKeys(result).length === 8
	) {
		return Object.freeze({
			status: result.status,
			persistenceConfirmed: true,
			authorityAndFenceConfirmedAtCommit: true,
			authorityAndFenceCurrent: false,
			disposition: "preserved",
			reconciliationRequired: true,
			recoveryFixtureUnverified: true,
			recoveryAuthenticated: false,
			sourceCoverageVerified: false,
			replayCoverageVerified: false,
			...falseGates,
		});
	}
	throw unavailable();
}

export function closedUnverifiedRecoveryFixture(options = {}) {
	assertEnvironment();
	let captured;
	try {
		captured = capturePlainData(options, ["failAtInspection"]);
	} catch {
		throw unavailable();
	}
	if (
		Reflect.ownKeys(captured).some((key) => key !== "failAtInspection") ||
		(captured.failAtInspection !== undefined &&
			(!Number.isSafeInteger(captured.failAtInspection) ||
				captured.failAtInspection < 1))
	) {
		throw unavailable();
	}
	const recovery = Object.freeze(Object.create(null));
	const state = {
		available: true,
		failAtInspection: captured.failAtInspection,
		inspections: 0,
	};
	recoveryFixtures.set(recovery, state);
	return Object.freeze({
		recovery,
		fail() {
			assertEnvironment();
			state.available = false;
		},
		status() {
			assertEnvironment();
			return Object.freeze({
				available: state.available,
				inspections: state.inspections,
				recoveryFixtureUnverified: true,
				recoveryAuthenticated: false,
				sourceCoverageVerified: false,
				replayCoverageVerified: false,
			});
		},
	});
}

export function createOperationalClosedDurableIntakeRootFixture(input) {
	assertEnvironment();
	let captured;
	try {
		captured = capturePlainData(input, ["coordinator", "recovery", "source"]);
	} catch {
		throw unavailable();
	}
	if (Reflect.ownKeys(captured).length !== 3) throw unavailable();
	dependency(captured.coordinator, ["submitSns", "close"]);
	dependency(captured.source, ["receive", "closeAndWait"]);
	if (!recoveryFixtures.has(captured.recovery)) throw unavailable();

	const ingress = createDurableSnsIngress({
		coordinator: captured.coordinator,
	});
	const consumer = createDurableSqsPreservingConsumer({
		source: captured.source,
		ingress,
	});
	let started = false;
	let closed = false;
	let stopped = false;
	let uncertain = false;
	let active;
	let closing;
	let terminal;

	function snapshot() {
		const source = consumer.status();
		return Object.freeze({
			phase: stopped
				? "OPERATIONAL_INTAKE_CLOSED_STOPPED"
				: started
					? source.phase
					: "OPERATIONAL_INTAKE_CLOSED_NOT_STARTED",
			started,
			closed,
			uncertain: uncertain || source.uncertain,
			reconciliationRequired: true,
			recoveryFixtureUnverified: true,
			recoveryAuthenticated: false,
			sourceCoverageVerified: false,
			replayCoverageVerified: false,
			...falseGates,
		});
	}

	const root = Object.freeze({
		start() {
			assertEnvironment();
			if (started || closed || uncertain) throw unavailable();
			inspectRecoveryFixture(captured.recovery);
			started = true;
			return snapshot();
		},
		pollOnce() {
			assertEnvironment();
			if (!started || closed || uncertain || active) throw unavailable();
			active = (async () => {
				try {
					assertEnvironment();
					inspectRecoveryFixture(captured.recovery);
					const result = await consumer.pollOnce();
					assertEnvironment();
					inspectRecoveryFixture(captured.recovery);
					return closedResult(result);
				} catch {
					uncertain = true;
					throw new Error(
						"operational closed durable intake requires reconciliation",
					);
				} finally {
					active = undefined;
				}
			})();
			return active;
		},
		status() {
			assertEnvironment();
			if (terminal) return terminal;
			try {
				inspectRecoveryFixture(captured.recovery);
			} catch {
				uncertain = true;
			}
			return snapshot();
		},
		closeAndWait() {
			if (!environmentCurrent()) uncertain = true;
			if (terminal) {
				assertEnvironment();
				return Promise.resolve(terminal);
			}
			if (closing) return closing;
			try {
				inspectRecoveryFixture(captured.recovery);
			} catch {
				uncertain = true;
			}
			closed = true;
			closing = (async () => {
				const sourceClose = Promise.resolve().then(() =>
					consumer.closeAndWait(),
				);
				const [work, sourceResult] = await Promise.allSettled([
					active ?? Promise.resolve(),
					sourceClose,
				]);
				ingress.close();
				let coordinatorClosed = false;
				try {
					await captured.coordinator.close();
					coordinatorClosed = true;
				} catch {
					coordinatorClosed = false;
				}
				const disposition =
					sourceResult.status === "fulfilled" ? sourceResult.value : undefined;
				uncertain ||=
					work.status === "rejected" ||
					sourceResult.status !== "fulfilled" ||
					disposition?.closed !== true ||
					disposition.clean !== false ||
					disposition.deletePermitted !== false ||
					disposition.uncertain !== false ||
					!coordinatorClosed;
				stopped = true;
				terminal = snapshot();
				return terminal;
			})();
			return closing;
		},
	});
	return Object.freeze({ root });
}
