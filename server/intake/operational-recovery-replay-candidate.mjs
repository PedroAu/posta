// Narrow operational loader for the replay-only systemd unit. It exposes no
// fixture constructor, path, database or callback.
import { loadProtectedRecoveryReplayCandidate as load } from "./operational-recovery-workspace-engine.mjs";

export function loadProtectedRecoveryReplayCandidate() {
	return load();
}
