// Narrow production composition for the recovery journal seal V2. It accepts
// no paths, callbacks, credentials or handover objects from its caller.
import {
	claimOperationalAuthorityHandoverClosed,
	loadOperationalAuthorityHandoverClosed,
	openOperationalAuthorityHandoverForStaging,
} from "./operational-authority-handover-loader-engine.mjs";
import { prepareOperationalRecoveryJournalSealV2FromPinnedCredentials } from "./operational-recovery-journal-seal-v2-engine.mjs";
import { loadOperationalRecoveryJournalSealV2PinnedCredentials } from "./operational-recovery-journal-seal-v2-loader-engine.mjs";

const unavailable = () =>
	new Error("operational recovery journal seal v2 unavailable");

export function loadOperationalRecoveryJournalSealV2() {
	try {
		const handoverCapability = loadOperationalAuthorityHandoverClosed();
		const handoverSession =
			claimOperationalAuthorityHandoverClosed(handoverCapability);
		const verifiedHandover =
			openOperationalAuthorityHandoverForStaging(handoverSession);
		const pinnedCredentials =
			loadOperationalRecoveryJournalSealV2PinnedCredentials();
		return prepareOperationalRecoveryJournalSealV2FromPinnedCredentials({
			pinnedCredentials,
			verifiedHandover,
		});
	} catch {
		throw unavailable();
	}
}
