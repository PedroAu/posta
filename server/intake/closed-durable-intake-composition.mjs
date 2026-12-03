// Local CLOSED composition for the durable SNS -> SQS persistence boundary.
// It deliberately exposes neither the coordinator, ingress, source nor a
// receipt handle. Production still requires a fixed issuer for the writable
// spool, authority/fence/key material and the inspected SQS source.
import { types } from "node:util";
import { capturePlainData } from "../plain-data.mjs";
import { createDurableSnsIngress } from "./durable-sns-ingress.mjs";
import { createDurableSqsPreservingConsumer } from "./durable-sqs-preserving-consumer.mjs";

const unavailable = () =>
	new Error("closed durable intake composition unavailable");

const falseGates = Object.freeze({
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
const unresolvedCoverage = Object.freeze({
	reconciliationRequired: true,
	sourceCoverageVerified: false,
	replayCoverageVerified: false,
});

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	) {
		throw unavailable();
	}
}

function assertDependency(value, methods) {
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

function closedResult(result) {
	if (
		result?.status === "empty" &&
		result.clean === false &&
		result.deletePermitted === false &&
		Reflect.ownKeys(result).length === 3
	) {
		return Object.freeze({
			fixtureOnly: true,
			status: "empty",
			persistenceConfirmed: false,
			...unresolvedCoverage,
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
			fixtureOnly: true,
			status: result.status,
			persistenceConfirmed: true,
			authorityAndFenceConfirmedAtCommit: true,
			authorityAndFenceCurrent: false,
			disposition: "preserved",
			...unresolvedCoverage,
			...falseGates,
		});
	}
	throw unavailable();
}

export function createClosedDurableIntakeCompositionFixture(input) {
	assertFixtureEnvironment();
	let coordinator;
	let source;
	try {
		const captured = capturePlainData(input, ["coordinator", "source"]);
		if (Reflect.ownKeys(captured).length !== 2) throw unavailable();
		coordinator = captured.coordinator;
		source = captured.source;
		assertDependency(coordinator, ["submitSns", "close"]);
		assertDependency(source, ["receive", "closeAndWait"]);
	} catch {
		throw unavailable();
	}

	const ingress = createDurableSnsIngress({ coordinator });
	const consumer = createDurableSqsPreservingConsumer({ source, ingress });
	let closed = false;
	let lifecycleUncertain = false;
	let closing;

	return Object.freeze({
		async pollOnce() {
			assertFixtureEnvironment();
			if (closed || closing) throw unavailable();
			try {
				return closedResult(await consumer.pollOnce());
			} catch {
				throw new Error("closed durable intake requires reconciliation");
			}
		},
		status() {
			const state = consumer.status();
			return Object.freeze({
				fixtureOnly: true,
				phase: state.phase,
				closed: closed || state.closed,
				uncertain: state.uncertain || lifecycleUncertain,
				...unresolvedCoverage,
				...falseGates,
			});
		},
		closeAndWait() {
			if (closing) return closing;
			closed = true;
			closing = (async () => {
				const [consumerResult] = await Promise.allSettled([
					consumer.closeAndWait(),
				]);
				ingress.close();
				let coordinatorClosed = false;
				try {
					await coordinator.close();
					coordinatorClosed = true;
				} catch {
					coordinatorClosed = false;
				}
				const disposition =
					consumerResult.status === "fulfilled"
						? consumerResult.value
						: undefined;
				const uncertain =
					consumerResult.status !== "fulfilled" ||
					disposition?.closed !== true ||
					typeof disposition?.uncertain !== "boolean" ||
					disposition.clean !== false ||
					disposition.deletePermitted !== false ||
					!coordinatorClosed ||
					disposition?.uncertain === true;
				lifecycleUncertain = uncertain;
				return Object.freeze({
					fixtureOnly: true,
					closed: true,
					uncertain,
					...unresolvedCoverage,
					...falseGates,
				});
			})();
			return closing;
		},
	});
}
