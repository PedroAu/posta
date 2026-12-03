// Fixed composition for the first production-mode generation. It opens the
// reviewed stores and authenticates two health-only peers, but never exposes
// domain work, ingress, authority, ACK, deletion, provider or sending.
import { loadOperationalClosedGeneration } from "./operational-closed-generation-loader.mjs";
import { consumeOperationalClosedGenerationCapability } from "./operational-closed-generation-loader-engine.mjs";
import { loadOperationalClosedCoordinatorPeers } from "./operational-closed-peer.mjs";
import { consumeOperationalClosedCoordinatorPeers } from "./operational-closed-peer-engine.mjs";

const roots = new WeakMap();
const unavailable = () =>
	new Error("operational closed generation unavailable");
const closed = (phase) =>
	Object.freeze({
		phase,
		reconciliationRequired: true,
		clean: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		physicalTableBound: false,
		recoveryValidated: false,
		externalOutcomeConfirmed: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});

export async function createOperationalClosedGenerationRoot() {
	const generationCapability = await loadOperationalClosedGeneration();
	let generation;
	let peers;
	try {
		generation =
			consumeOperationalClosedGenerationCapability(generationCapability);
		peers = consumeOperationalClosedCoordinatorPeers(
			loadOperationalClosedCoordinatorPeers(),
		);
	} catch {
		generation?.close();
		throw unavailable();
	}
	let resolveStopped;
	const stopped = new Promise((resolve) => {
		resolveStopped = resolve;
	});
	const root = Object.freeze({
		async start() {
			const state = roots.get(root);
			if (!state || state.started || state.stopping) throw unavailable();
			state.started = true;
			const health = await Promise.all([
				state.peers.receiver.health(),
				state.peers.worker.health(),
			]);
			if (
				health.some(
					(result) =>
						result.status !== "closed" || result.workPermitted !== false,
				)
			)
				throw unavailable();
			state.status = closed("OPERATIONAL_CLOSED");
			return state.status;
		},
		status() {
			const state = roots.get(root);
			if (!state) throw unavailable();
			return state.status;
		},
		async wait() {
			const state = roots.get(root);
			if (!state?.started) throw unavailable();
			await Promise.race([
				state.stopped,
				Promise.race([
					state.peers.receiver.closed,
					state.peers.worker.closed,
				]).then(() => {
					if (!state.stopping) throw unavailable();
				}),
			]);
			return state.status;
		},
		async stopAndWait() {
			const state = roots.get(root);
			if (!state) throw unavailable();
			if (state.stopPromise) return state.stopPromise;
			state.stopping = true;
			state.stopPromise = (async () => {
				const results = await Promise.allSettled([
					state.peers.receiver.close(),
					state.peers.worker.close(),
				]);
				state.generation.close();
				state.status = closed("OPERATIONAL_CLOSED_STOPPED");
				state.resolveStopped();
				if (results.some((result) => result.status === "rejected"))
					throw unavailable();
				return state.status;
			})();
			return state.stopPromise;
		},
	});
	roots.set(root, {
		generation,
		peers,
		started: false,
		stopping: false,
		stopPromise: undefined,
		stopped,
		resolveStopped,
		status: closed("OPERATIONAL_CLOSED_NOT_STARTED"),
	});
	return root;
}
