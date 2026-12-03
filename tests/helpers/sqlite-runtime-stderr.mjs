import assert from "node:assert/strict";

// Node 22 emits this runtime notice when node:sqlite is imported. Permit the
// complete known notice only: application output and other warnings still fail.
export function assertEmptyOrSqliteRuntimeWarning(stderr) {
	assert.equal(typeof stderr, "string");
	if (stderr === "") return;
	const pid = /^\(node:([1-9]\d*)\)/.exec(stderr)?.[1];
	assert.ok(pid, "Unexpected stderr instead of the SQLite runtime notice");
	assert.equal(
		stderr,
		`(node:${pid}) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n` +
			"(Use `node --trace-warnings ...` to show where the warning was created)\n",
	);
}
