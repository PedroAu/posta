// Binds process termination requests to the closed replay root. The handler
// never exits directly: it requests the root's bounded stop and lets the active
// run durably finalize its closed report before the event loop can drain.

const unavailable = () =>
	new Error("operational closed recovery signal binding unavailable");

export function bindOperationalClosedRecoverySignals(root, source = process) {
	if (
		!root ||
		typeof root.stopAndWait !== "function" ||
		!source ||
		typeof source.on !== "function" ||
		typeof source.removeListener !== "function"
	)
		throw unavailable();
	let stop;
	let closed = false;
	const request = () => {
		if (closed) return stop ?? Promise.resolve();
		if (!stop) stop = Promise.resolve().then(() => root.stopAndWait());
		return stop;
	};
	const onTerm = () => void request().catch(() => {});
	const onInterrupt = () => void request().catch(() => {});
	source.on("SIGTERM", onTerm);
	source.on("SIGINT", onInterrupt);
	return Object.freeze({
		request,
		async close() {
			if (!closed) {
				closed = true;
				source.removeListener("SIGTERM", onTerm);
				source.removeListener("SIGINT", onInterrupt);
			}
			if (stop) await stop;
		},
	});
}
