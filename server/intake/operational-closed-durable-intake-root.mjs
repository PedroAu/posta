// Production barrier for the future single CLOSED intake composition. The SQS
// source can be constructed today, but there is no compatible production
// issuer for the writable ordered spool or source/replay coverage. Therefore
// this zero-argument root closes the unpolled source and fails before receive.
import { createOperationalPreservingSqsSource } from "./operational-preserving-sqs-source.mjs";

const unavailable = () =>
	new Error("operational closed durable intake root unavailable");

export async function createOperationalClosedDurableIntakeRoot(...args) {
	if (args.length !== 0) throw unavailable();
	let source;
	try {
		source = createOperationalPreservingSqsSource();
		// No writable operational coordinator/recovery coverage issuer exists.
		throw unavailable();
	} catch {
		if (source) {
			try {
				await source.closeAndWait();
			} catch {}
		}
		throw unavailable();
	}
}
