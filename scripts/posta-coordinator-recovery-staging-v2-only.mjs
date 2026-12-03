// Fixed validation-only entrypoint for an already sealed recovery staging V2
// package. Exit 0 proves only cold-load integrity with every operational gate
// still closed; it never creates, mutates, installs or promotes a staging.
import {
	claimOperationalRecoveryStagingV2,
	inspectOperationalRecoveryStagingV2,
	loadOperationalRecoveryStagingV2,
} from "../server/intake/operational-recovery-stager.mjs";

try {
	const capability = loadOperationalRecoveryStagingV2();
	const session = claimOperationalRecoveryStagingV2(capability);
	const result = inspectOperationalRecoveryStagingV2(session);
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
