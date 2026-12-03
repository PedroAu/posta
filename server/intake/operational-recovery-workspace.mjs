// Narrow operational surface. No configurable path, owner, group, callback,
// client, credential, or fixture constructor is exported from this module.
import {
	inspectProtectedRecoveryWorkspace as inspect,
	loadProtectedRecoveryCandidate as load,
	openProtectedRecoveryWorkspace as open,
} from "./operational-recovery-workspace-engine.mjs";

export function loadProtectedRecoveryCandidate() {
	return load();
}

export function openProtectedRecoveryWorkspace(capability) {
	return open(capability);
}

export function inspectProtectedRecoveryWorkspace(workspace) {
	return inspect(workspace);
}
