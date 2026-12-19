// 0.2.1 lote S2. Policy 11 owner SES sender entry (Node side of two units).
//
// This process holds the SES credential and has no network: the unit runs
// with PrivateNetwork=yes and AF_UNIX only. It imports no AWS SDK, no network
// module and performs no STS preflight. It signs one SendEmail request and
// hands it to the separate TLS writer (scripts/posta_owner_ses_tls_writer.py,
// no credential, network to SES only) through the production handoff port.
// The unsupervised SDK sender (posta-operational-owner-ses.mjs) is unchanged.

import {
	assertOwnerSesServiceHandoff,
	closeOwnerSesChannel,
	loadOwnerSesServiceChannel,
} from "../server/intake/operational-owner-ses-channel.mjs";
import { loadOwnerSesMaterial } from "../server/intake/operational-owner-ses-material.mjs";
import {
	closeOwnerSesWriterHandoff,
	createOwnerSesWriterHandoff,
} from "../server/intake/operational-owner-ses-writer-handoff.mjs";
import {
	assertOwnerSesNoNetwork,
	runOwnerSesRuntimeV11,
} from "./owner-ses-runtime-v11.mjs";

// Inherited next to the supervisor-created FD34. The writer end is held by the
// TLS writer unit; the launcher composition is a separate lot.
const writerHandoffFd = 35;

const controller = new AbortController();
let channel, port;
function stop() {
	controller.abort();
	if (channel) closeOwnerSesChannel(channel);
	if (port) closeOwnerSesWriterHandoff(port);
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
try {
	if (process.env.POSTA_INTAKE_ROLE !== "owner-ses")
		throw new Error("role unavailable");
	// No credential is read and no descriptor is touched unless the unit has
	// no network beyond loopback. The runtime repeats the check.
	assertOwnerSesNoNetwork();
	const material = loadOwnerSesMaterial();
	channel = loadOwnerSesServiceChannel(material.config);
	// The fence is the live, pinned FD34 pair: the coordinator holds the global
	// exclusion for as long as it keeps this channel.
	const bound = channel;
	port = createOwnerSesWriterHandoff({
		handoffFd: writerHandoffFd,
		assertFence: () => assertOwnerSesServiceHandoff(bound, material.config),
	});
	await runOwnerSesRuntimeV11(channel, material, port, controller.signal);
} catch {
	// Neither exception strings nor request/response material belong in logs.
	process.stderr.write('{"ownerSes":"unavailable"}\n');
	process.exitCode = 1;
} finally {
	process.removeListener("SIGTERM", stop);
	process.removeListener("SIGINT", stop);
	stop();
}
