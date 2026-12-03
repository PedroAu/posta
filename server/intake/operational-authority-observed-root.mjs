// Coordinator root for the authority-observed generation. Observation changes
// only the descriptive phase; every operational gate remains closed.

import { operationalAttestedClosedEvidenceFields } from "./operational-attested-closed-contract.mjs";
import { loadOperationalAuthorityObservedPeers } from "./operational-authority-observed-peer.mjs";
import { loadOperationalClosedGeneration } from "./operational-closed-generation-loader.mjs";
import { consumeOperationalClosedGenerationCapability } from "./operational-closed-generation-loader-engine.mjs";

const unavailable = () =>
	new Error("operational authority observed root unavailable");
const status = (phase, observation) =>
	Object.freeze({
		phase,
		reconciliationRequired: true,
		challengeBound: phase === "AUTHORITY_OBSERVED_CLOSED",
		mutualTlsObserved: phase === "AUTHORITY_OBSERVED_CLOSED",
		authorityObserved: phase === "AUTHORITY_OBSERVED_CLOSED",
		observationSequence: observation?.observationSequence ?? null,
		observedAt: observation?.observedAt ?? null,
		validUntil: observation?.validUntil ?? null,
		...Object.fromEntries(
			operationalAttestedClosedEvidenceFields.map((field) => [
				field,
				observation?.[field] ?? null,
			]),
		),
		production: false,
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});

export async function createOperationalAuthorityObservedRoot() {
	const stores = consumeOperationalClosedGenerationCapability(
		await loadOperationalClosedGeneration(),
	);
	let peers;
	try {
		peers = loadOperationalAuthorityObservedPeers();
	} catch {
		stores.close();
		throw unavailable();
	}
	let current = status("AUTHORITY_OBSERVED_CLOSED_NOT_STARTED");
	let started = false;
	let stopping = false;
	let monitorFailure;
	let monitorTimer;
	let wakeMonitor;
	let lastObservation;
	const validObservation = (observation, previous) => {
		const observedAt = Date.parse(observation?.observedAt);
		const validUntil = Date.parse(observation?.validUntil);
		return (
			observation?.challengeBound === true &&
			observation?.mutualTlsObserved === true &&
			observation?.authorityObserved === true &&
			Number.isSafeInteger(observation.observationSequence) &&
			observation.observationSequence > 0 &&
			Number.isFinite(observedAt) &&
			Number.isFinite(validUntil) &&
			validUntil > Date.now() &&
			validUntil - observedAt > 0 &&
			validUntil - observedAt <= 5_000 &&
			operationalAttestedClosedEvidenceFields.every((field) =>
				/^[0-9a-f]{64}$/.test(observation[field] ?? ""),
			) &&
			(!previous ||
				(observation.observationSequence === previous.observationSequence
					? observation.observedAt === previous.observedAt &&
						observation.validUntil === previous.validUntil &&
						operationalAttestedClosedEvidenceFields.every(
							(field) => observation[field] === previous[field],
						) &&
						validUntil > Date.now() + 750
					: observation.observationSequence > previous.observationSequence &&
						observedAt > Date.parse(previous.observedAt) &&
						operationalAttestedClosedEvidenceFields.every(
							(field) => observation[field] === previous[field],
						)))
		);
	};
	const boundedHealth = () =>
		new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(unavailable()), 1_000);
			peers.observer.health().then(
				(value) => {
					clearTimeout(timer);
					resolve(value);
				},
				() => {
					clearTimeout(timer);
					reject(unavailable());
				},
			);
		});
	const delay = () =>
		new Promise((resolve) => {
			wakeMonitor = resolve;
			monitorTimer = setTimeout(resolve, 2_000);
		});
	const root = Object.freeze({
		async start() {
			if (started || stopping) throw unavailable();
			const [receiver, worker, observer] = await Promise.all([
				peers.receiver.health(),
				peers.worker.health(),
				peers.observer.health(),
			]);
			if (
				receiver.authorityObserved !== false ||
				worker.authorityObserved !== false ||
				!validObservation(observer)
			)
				throw unavailable();
			lastObservation = observer;
			started = true;
			current = status("AUTHORITY_OBSERVED_CLOSED", observer);
			monitorFailure = (async () => {
				while (!stopping) {
					await delay();
					if (stopping) return;
					const next = await boundedHealth();
					if (!validObservation(next, lastObservation)) throw unavailable();
					lastObservation = next;
					current = status("AUTHORITY_OBSERVED_CLOSED", next);
				}
			})();
			return current;
		},
		status() {
			return current;
		},
		async wait() {
			if (!started) throw unavailable();
			await Promise.race([
				...Object.values(peers).map((peer) => peer.closed),
				monitorFailure,
			]);
			if (!stopping) throw unavailable();
			return current;
		},
		async stopAndWait() {
			if (stopping) return current;
			stopping = true;
			clearTimeout(monitorTimer);
			wakeMonitor?.();
			const results = await Promise.allSettled(
				Object.values(peers).map((peer) => peer.close()),
			);
			stores.close();
			current = status("AUTHORITY_OBSERVED_CLOSED_STOPPED");
			if (results.some((result) => result.status === "rejected"))
				throw unavailable();
			return current;
		},
	});
	return root;
}
