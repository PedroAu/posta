// Fixed entrypoint for copy-only recovery replay. Exit 0 means only that a
// durable closed report was produced; it never promotes, admits, ACKs, deletes
// queue messages or enables sending.
import { createOperationalClosedRecoveryReplayRoot } from "../server/intake/operational-closed-recovery-replay-root.mjs";
import { bindOperationalClosedRecoverySignals } from "../server/intake/operational-closed-recovery-replay-signals.mjs";
import { loadProtectedRecoveryReplayCandidate } from "../server/intake/operational-recovery-replay-candidate.mjs";
import { loadProtectedRecoveryReplayInputs } from "../server/intake/operational-recovery-replay-inputs.mjs";

let signals;
try {
	const candidate = loadProtectedRecoveryReplayCandidate();
	const inputs = loadProtectedRecoveryReplayInputs();
	const root = createOperationalClosedRecoveryReplayRoot(candidate, inputs);
	signals = bindOperationalClosedRecoverySignals(root);
	const result = await root.start();
	if (
		!["COPY_REPLAYED_CLOSED", "COPY_REPLAY_BLOCKED"].includes(result.phase) ||
		result.reconciliationRequired !== true ||
		result.clean !== false ||
		result.authorityCurrent !== false ||
		result.authorityHeadVerified !== false ||
		result.physicalTableBound !== false ||
		result.externalOutcomeConfirmed !== false ||
		result.admission !== false ||
		result.ack !== false ||
		result.deletePermitted !== false ||
		result.send !== false ||
		result.productionReady !== false
	)
		process.exitCode = 1;
} catch {
	process.exitCode = 1;
} finally {
	try {
		await signals?.close();
	} catch {
		process.exitCode = 1;
	}
}
