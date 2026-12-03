// Manual systemd entrypoint. It writes no stdout and exit 0 means only that a
// closed staging plus a sealed pending publication candidate became durable.
import { materializeOperationalRecoveryStagingV2 } from "../server/intake/operational-recovery-staging-materializer.mjs";

try {
	const result = await materializeOperationalRecoveryStagingV2();
	if (
		result.historicalArtifactBindingVerified !== true ||
		result.preReplayCopyIdentityVerified !== true ||
		result.stagedCopyBound !== true ||
		result.physicalTableBound !== false ||
		result.authorityCurrent !== false ||
		result.authorityHeadVerified !== false ||
		result.recoveryValidated !== false ||
		result.recoveryPermitted !== false ||
		result.activationPermitted !== false ||
		result.clean !== false ||
		result.admission !== false ||
		result.ack !== false ||
		result.deletePermitted !== false ||
		result.retryPermitted !== false ||
		result.send !== false ||
		result.production !== false ||
		result.productionReady !== false
	)
		process.exitCode = 1;
} catch {
	process.exitCode = 1;
}
