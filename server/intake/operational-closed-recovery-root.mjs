// Permanently closed coordinator root for inspection of protected recovery
// copies. It has no provider, AWS, network, authority, ACK, delete, admission,
// or send dependency. Inspection never promotes the copies or clears dirty.
import {
	inspectProtectedRecoveryWorkspace,
	openProtectedRecoveryWorkspace,
} from "./operational-recovery-workspace.mjs";

const unavailable = () => new Error("operational recovery-only unavailable");
const roots = new WeakMap();
const closed = (phase, observations = undefined) =>
	Object.freeze({
		phase,
		...(observations ? { observations: Object.freeze(observations) } : {}),
		reconciliationRequired: true,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});

async function inspectCopies(workspace) {
	return closed(
		"COPY_INVENTORIED",
		await inspectProtectedRecoveryWorkspace(workspace),
	);
}

export function createOperationalRecoveryOnlyRoot(capability) {
	let workspace;
	try {
		workspace = openProtectedRecoveryWorkspace(capability);
	} catch {
		throw unavailable();
	}
	const root = Object.freeze({
		async start() {
			const state = roots.get(root);
			if (!state || state.started || state.stopped) throw unavailable();
			state.started = true;
			try {
				state.status = await inspectCopies(state.workspace);
				return state.status;
			} catch {
				state.status = closed("COPY_RECONCILIATION_BLOCKED", {
					replayAttempted: false,
					externalOutcomeConfirmed: false,
				});
				throw unavailable();
			}
		},
		status() {
			const state = roots.get(root);
			if (!state) throw unavailable();
			return state.status;
		},
		async stopAndWait() {
			const state = roots.get(root);
			if (!state) throw unavailable();
			state.stopped = true;
			state.status = closed("STOPPED", {
				replayAttempted: false,
				externalOutcomeConfirmed: false,
			});
			return state.status;
		},
	});
	roots.set(root, {
		workspace,
		started: false,
		stopped: false,
		status: closed("NOT_STARTED"),
	});
	return root;
}
