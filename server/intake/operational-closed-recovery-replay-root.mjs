// Permanently closed composition for bounded replay on private recovery copies.
// The public root accepts only opaque candidate/input capabilities and never
// exposes paths, SQL, credentials, authority, ACK, delete or send operations.

import { runOperationalClosedRecoveryReplay } from "./operational-closed-recovery-replay-engine.mjs";
import {
	consumeProtectedRecoveryReplayInputs,
	destroyProtectedRecoveryReplayInputs,
} from "./operational-recovery-replay-inputs-engine.mjs";
import {
	claimProtectedRecoveryWorkspaceForReplay,
	openProtectedRecoveryWorkspace,
} from "./operational-recovery-workspace-engine.mjs";

const unavailable = () =>
	new Error("operational closed recovery replay unavailable");
const roots = new WeakMap();
const closed = (phase, extra = {}) =>
	Object.freeze({
		phase,
		...extra,
		reconciliationRequired: true,
		clean: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		physicalTableBound: false,
		externalOutcomeConfirmed: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});

export function createOperationalClosedRecoveryReplayRoot(
	candidateCapability,
	inputsCapability,
) {
	let workspace;
	let replayWorkspace;
	let inputsSession;
	try {
		workspace = openProtectedRecoveryWorkspace(candidateCapability);
		replayWorkspace = claimProtectedRecoveryWorkspaceForReplay(workspace);
		inputsSession = consumeProtectedRecoveryReplayInputs(inputsCapability);
	} catch {
		if (inputsSession) {
			try {
				destroyProtectedRecoveryReplayInputs(inputsSession);
			} catch {}
		}
		throw unavailable();
	}
	const root = Object.freeze({
		async start() {
			const state = roots.get(root);
			if (!state || state.started || state.stopped) throw unavailable();
			state.started = true;
			state.status = closed("COPY_REPLAY_RUNNING");
			state.active = (async () => {
				try {
					const result = await runOperationalClosedRecoveryReplay({
						replayWorkspace: state.replayWorkspace,
						inputsSession: state.inputsSession,
						shouldStop: () => state.stopRequested,
					});
					state.status = closed(result.phase, result);
					return state.status;
				} catch {
					state.status = closed("COPY_REPLAY_RECONCILIATION_BLOCKED", {
						blocker: "REPLAY_UNAVAILABLE_OR_UNCERTAIN",
					});
					throw unavailable();
				} finally {
					if (!state.inputsDestroyed) {
						state.inputsDestroyed = true;
						try {
							destroyProtectedRecoveryReplayInputs(state.inputsSession);
						} catch {}
					}
				}
			})();
			return state.active;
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
			state.stopRequested = true;
			if (!state.started) {
				if (!state.inputsDestroyed) {
					state.inputsDestroyed = true;
					destroyProtectedRecoveryReplayInputs(state.inputsSession);
				}
				state.status = closed("STOPPED_BEFORE_REPLAY");
				return state.status;
			}
			try {
				await state.active;
			} catch {}
			return state.status;
		},
	});
	roots.set(root, {
		replayWorkspace,
		inputsSession,
		inputsDestroyed: false,
		started: false,
		stopped: false,
		stopRequested: false,
		active: undefined,
		status: closed("NOT_STARTED"),
	});
	return root;
}
