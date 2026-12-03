import { constants, openSync } from "node:fs";
import {
	consumeOperationalWritableCoordinatorContext,
	loadOperationalWritableCoordinatorContextFixture,
} from "../../server/intake/operational-writable-coordinator-context-engine.mjs";

process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";
delete process.env.AWS_LAMBDA_FUNCTION_NAME;

const input = JSON.parse(
	Buffer.from(process.argv[2], "base64url").toString("utf8"),
);
const context = consumeOperationalWritableCoordinatorContext(
	await loadOperationalWritableCoordinatorContextFixture({
		...input,
		spoolFd: openSync(
			input.spoolPath,
			constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CLOEXEC,
		),
	}),
);
if (
	context.status().journalValidationObserved !== true ||
	context.status().journalVerified !== false ||
	context.status().journalEntriesObserved !== 1
)
	process.exit(2);

// Deliberately omit close() to exercise process-death cleanup of the privately
// owned SQLite connection. This does not simulate a commit in flight.
process.exit(0);
