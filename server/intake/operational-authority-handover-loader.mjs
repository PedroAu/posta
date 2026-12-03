// Narrow production surface: zero-argument load, opaque claim and closed-only
// inspection. Fixture and staging bridge stay confined to the engine module.
import {
	claimOperationalAuthorityHandoverClosed as claim,
	inspectOperationalAuthorityHandoverClosed as inspect,
	loadOperationalAuthorityHandoverClosed as load,
} from "./operational-authority-handover-loader-engine.mjs";

export function loadOperationalAuthorityHandoverClosed() {
	return load();
}

export function claimOperationalAuthorityHandoverClosed(capability) {
	return claim(capability);
}

export function inspectOperationalAuthorityHandoverClosed(session) {
	return inspect(session);
}
