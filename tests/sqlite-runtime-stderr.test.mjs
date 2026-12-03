import assert from "node:assert/strict";
import test from "node:test";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

const notice =
	"(node:123) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n" +
	"(Use `node --trace-warnings ...` to show where the warning was created)\n";

test("stderr guard permits empty output and the complete SQLite runtime notice", () => {
	assertEmptyOrSqliteRuntimeWarning("");
	assertEmptyOrSqliteRuntimeWarning(notice);
});

test("stderr guard rejects application output, other warnings and incomplete notices", () => {
	for (const stderr of [
		"error\n",
		`${notice}secret\n`,
		`prefix\n${notice}`,
		`${notice}\n`,
		notice + notice,
		notice.replace("SQLite", "Unexpected"),
		notice.split("\n")[0] + "\n",
		notice.replace("(node:123)", "(node:0)"),
	]) {
		assert.throws(() => assertEmptyOrSqliteRuntimeWarning(stderr));
	}
	assert.throws(() => assertEmptyOrSqliteRuntimeWarning(null));
});
