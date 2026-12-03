// Manual, networkless cold reopen of an already sealed generation-genesis
// phase. Exit 0 proves only the pinned phase and both empty journals reopened;
// every authority, recovery, acknowledgement and production gate stays closed.
import {
	inspectOperationalRecoveryGenerationGenesisColdV2,
	loadOperationalRecoveryGenerationGenesisColdV2,
} from "../server/intake/operational-recovery-generation-genesis-cold-loader.mjs";

try {
	const capability = await loadOperationalRecoveryGenerationGenesisColdV2();
	const result = inspectOperationalRecoveryGenerationGenesisColdV2(capability);
	if (
		result.protocol !==
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_CLOSED_V2" ||
		result.phaseSealValidated !== true ||
		result.mainJournalVerified !== true ||
		result.spoolJournalVerified !== true ||
		result.spoolCheckpointProtocol !==
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2" ||
		result.generationGenesesInstalled !== true ||
		result.generationColdReopened !== true ||
		result.fixtureOnly !== false ||
		result.provenanceVerified !== false ||
		result.generationPackageBound !== false ||
		result.finalSealProduced !== false ||
		result.stagingPackageBound !== false ||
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
