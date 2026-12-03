// Narrow production surface. It accepts no configurable filesystem path,
// callback, database, AWS client or transport.
import {
	claimOperationalRecoveryReplayHandoff as claim,
	inspectOperationalRecoveryReplayHandoff as inspect,
	loadOperationalRecoveryReplayHandoff as load,
} from "./operational-recovery-handoff-loader-engine.mjs";

export function loadOperationalRecoveryReplayHandoff() {
	return load();
}

export function claimOperationalRecoveryReplayHandoff(capability) {
	return claim(capability);
}

export function inspectOperationalRecoveryReplayHandoff(session) {
	return inspect(session);
}
