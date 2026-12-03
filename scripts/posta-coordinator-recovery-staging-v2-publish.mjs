// Root-only manual publisher. Exit 0 means only that the already sealed closed
// reference is durably installed; the candidate is deliberately retained.
import { publishOperationalRecoveryStagingReference } from "../server/intake/operational-recovery-staging-reference-publisher.mjs";

try {
	const result = publishOperationalRecoveryStagingReference();
	const state = [result.installed, result.idempotent, result.reconciled];
	const validState = [
		[true, false, false],
		[false, true, false],
		[true, true, true],
	].some((expected) =>
		expected.every((value, index) => state[index] === value),
	);
	if (typeof result.stagingId !== "string" || !validState) process.exitCode = 1;
} catch {
	process.exitCode = 1;
}
