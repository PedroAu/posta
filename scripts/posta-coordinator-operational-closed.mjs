// Final zero-argument coordinator entrypoint for the CLOSED generation.
import { writeSync } from "node:fs";
import { createOperationalClosedGenerationRoot } from "../server/intake/operational-closed-generation-root.mjs";

let root;
let stopping;
const stop = () => {
	if (root && !stopping) stopping = root.stopAndWait();
};

try {
	root = await createOperationalClosedGenerationRoot();
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	const result = await root.start();
	if (
		result.phase !== "OPERATIONAL_CLOSED" ||
		result.reconciliationRequired !== true ||
		[
			"clean",
			"authorityCurrent",
			"authorityHeadVerified",
			"physicalTableBound",
			"recoveryValidated",
			"externalOutcomeConfirmed",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		].some((field) => result[field] !== false)
	)
		throw new Error("operational closed generation unavailable");
	const notifyFd = Number.parseInt(
		process.env.POSTA_CLOSED_NOTIFY_FD ?? "",
		10,
	);
	if (!Number.isSafeInteger(notifyFd) || notifyFd < 3)
		throw new Error("operational closed generation unavailable");
	const ready = Buffer.from(
		"READY=1\nSTATUS=operational generation remains closed\n",
	);
	if (writeSync(notifyFd, ready) !== ready.length)
		throw new Error("operational closed generation unavailable");
	await root.wait();
	if (stopping) await stopping;
} catch {
	try {
		await (stopping ?? root?.stopAndWait());
	} catch {}
	process.exitCode = 1;
} finally {
	process.removeListener("SIGTERM", stop);
	process.removeListener("SIGINT", stop);
}
