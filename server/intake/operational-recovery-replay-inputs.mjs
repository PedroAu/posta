// Narrow production surface: no configurable path, parser, key accessor or
// fixture constructor is exported here.
import { loadProtectedRecoveryReplayInputs as load } from "./operational-recovery-replay-inputs-engine.mjs";

export function loadProtectedRecoveryReplayInputs() {
	return load();
}
