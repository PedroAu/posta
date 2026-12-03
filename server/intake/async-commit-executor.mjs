import { loadMigrations } from "../migrations/runner.mjs";
import {
	inspectJournalledMigrationPreflight,
	inspectJournalledMigrationPostflight,
	inspectJournalledCandidate0010Preflight,
	inspectJournalledCandidate0010Postflight,
} from "./journalled-migration-preflight.mjs";
import { createAsyncCommitExecutorWithMigrations } from "./async-commit-executor-engine.mjs";
export {
	FRESHNESS_JOURNAL_SCHEMA,
	runMainExecutorWithGuard,
	assertBoundMainRunner,
	runMainExecutorOperationWithGuard,
} from "./async-commit-executor-engine.mjs";
export function createAsyncCommitExecutor(options) {
	return createAsyncCommitExecutorWithMigrations(options, {
		loadMigrations,
		inspectJournalledMigrationPreflight,
		inspectJournalledMigrationPostflight,
		inspectJournalledCandidate0010Preflight,
		inspectJournalledCandidate0010Postflight,
	});
}
