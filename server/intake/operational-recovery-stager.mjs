// Fixed production surface for the physical recovery stager V2. Test fixtures
// and internal archive/replay bridges are intentionally not re-exported.
export {
	claimOperationalRecoveryStagingV2,
	inspectOperationalRecoveryStagingV2,
	loadOperationalRecoveryStagingV2,
	operationalRecoveryStagerV2ProductionIdentity,
	stageOperationalRecoveryV2,
} from "./operational-recovery-stager-engine.mjs";
