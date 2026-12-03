// Final receiver entrypoint: authenticated health/close plus fixed HTTP 503.
import { runOperationalClosedReceiver } from "../server/intake/operational-closed-receiver.mjs";

try {
	const result = await runOperationalClosedReceiver();
	if (
		result.role !== "receiver" ||
		result.closed !== true ||
		result.httpStatus !== 503 ||
		[
			"workPermitted",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		].some((field) => result[field] !== false)
	)
		throw new Error("operational closed receiver unavailable");
} catch {
	process.exit(1);
}
