// Narrow production surface. It accepts no configurable path, database,
// callback, AWS client, transport or secret.
import {
	claimOperationalRecoveryHistoricalArchive as claim,
	inspectOperationalRecoveryHistoricalArchive as inspect,
	loadOperationalRecoveryHistoricalArchive as load,
} from "./operational-recovery-archive-engine.mjs";

export function loadOperationalRecoveryHistoricalArchive() {
	return load();
}

export function claimOperationalRecoveryHistoricalArchive(capability) {
	return claim(capability);
}

export function inspectOperationalRecoveryHistoricalArchive(session) {
	return inspect(session);
}
