// Lot S4b-3a: the S2 Node sender checks, run under `node --permission` with exactly the read
// grants of the v11 launcher (posta-owner-ses-v11-supervised-openat.py PERMISSION_READS), inside
// the sender's own network namespace and with the handoff pair already installed at fd 35.
// Lab only: tests/linux/owner_ses_custody.py starts it; nothing here is shipped.
import { assertOwnerSesNoNetwork } from "../../scripts/owner-ses-runtime-v11.mjs";
import {
	closeOwnerSesWriterHandoff,
	createOwnerSesWriterHandoff,
} from "../../server/intake/operational-owner-ses-writer-handoff.mjs";

const result = {};
try {
	result.noNetwork = assertOwnerSesNoNetwork();
} catch {
	result.noNetwork = "refused";
}
try {
	const port = createOwnerSesWriterHandoff({
		handoffFd: 35,
		assertFence: () => true,
	});
	result.handoffPort = typeof port === "object";
	closeOwnerSesWriterHandoff(port);
} catch {
	result.handoffPort = "refused";
}
process.stdout.write(JSON.stringify(result) + "\n");
