// Fixed production entrypoint for the closed recovery inventory. A successful
// exit proves only that protected candidate bytes were copied and inspected.
// It never replays, promotes, admits, acknowledges, deletes or sends work.
import { createOperationalRecoveryOnlyRoot } from "../server/intake/operational-closed-recovery-root.mjs";
import { loadProtectedRecoveryCandidate } from "../server/intake/operational-recovery-workspace.mjs";

const fail = () => {
	process.exitCode = 1;
};

try {
	const capability = loadProtectedRecoveryCandidate();
	const root = createOperationalRecoveryOnlyRoot(capability);
	const result = await root.start();
	if (
		result.phase !== "COPY_INVENTORIED" ||
		result.reconciliationRequired !== true ||
		result.clean !== false ||
		result.admission !== false ||
		result.ack !== false ||
		result.deletePermitted !== false ||
		result.send !== false ||
		result.productionReady !== false ||
		result.observations?.authorityBindingVerified !== false ||
		result.observations?.storeBindingVerified !== false ||
		result.observations?.replayAttempted !== false ||
		result.observations?.externalOutcomeConfirmed !== false
	) {
		fail();
	}
} catch {
	fail();
}
