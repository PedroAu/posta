// Final worker entrypoint: authenticated health/close only, no provider work.
import { runOperationalClosedWorkerPeer } from "../server/intake/operational-closed-peer.mjs";

try {
	const result = await runOperationalClosedWorkerPeer();
	if (
		result.role !== "worker" ||
		result.closed !== true ||
		[
			"workPermitted",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		].some((field) => result[field] !== false)
	)
		throw new Error("operational closed worker unavailable");
} catch {
	process.exitCode = 1;
}
