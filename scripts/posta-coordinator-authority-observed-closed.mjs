#!/usr/bin/env node
import { writeSync } from "node:fs";
import { createOperationalAuthorityObservedRoot } from "../server/intake/operational-authority-observed-root.mjs";

let root;
let stopping;
const stop = () => {
	if (root && !stopping) stopping = root.stopAndWait();
};
try {
	root = await createOperationalAuthorityObservedRoot();
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	await root.start();
	const notify = process.env.POSTA_CLOSED_NOTIFY_FD;
	if (!/^[3-9][0-9]*$/.test(notify ?? "")) throw new Error("unavailable");
	const ready = Buffer.from(
		"READY=1\nSTATUS=authority observed; generation remains closed\n",
	);
	if (writeSync(Number(notify), ready) !== ready.length)
		throw new Error("unavailable");
	await root.wait();
} catch {
	process.exitCode = 1;
} finally {
	try {
		await (stopping ?? root?.stopAndWait());
	} catch {
		process.exitCode = 1;
	}
	process.removeListener("SIGTERM", stop);
	process.removeListener("SIGINT", stop);
}
