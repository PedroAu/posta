import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	closeSync,
	mkdtempSync,
	openSync,
	readdirSync,
	renameSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

if (process.platform !== "linux") process.exit(1);

if (process.argv[2] === "--child") {
	const database = new DatabaseSync(
		"file:/proc/self/fd/3?mode=ro&immutable=1",
		{ readOnly: true },
	);
	try {
		database.exec(
			"PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON",
		);
		assert.equal(
			database.prepare("SELECT value FROM fixture").get().value,
			"sealed",
		);
		assert.throws(() => database.exec("INSERT INTO fixture VALUES('write')"));
		assert.equal(
			database.prepare("PRAGMA integrity_check").get().integrity_check,
			"ok",
		);
	} finally {
		database.close();
	}
	process.stdout.write("inherited-ro-immutable-ok\n");
	process.exit(0);
}

const root = mkdtempSync(join(tmpdir(), "posta-inherited-sqlite-"));
const original = join(root, "main.sqlite");
const renamed = join(root, "sealed.sqlite");
let descriptor;
try {
	let database = new DatabaseSync(original);
	database.exec(
		"CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES('sealed')",
	);
	database.close();
	chmodSync(original, 0o600);
	descriptor = openSync(original, "r");
	renameSync(original, renamed);
	database = new DatabaseSync(original);
	database.exec(
		"CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES('replacement')",
	);
	database.close();
	const child = spawnSync(
		process.execPath,
		[fileURLToPath(import.meta.url), "--child"],
		{
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe", descriptor],
			timeout: 10_000,
		},
	);
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout, "inherited-ro-immutable-ok\n");
	assert.equal(
		readdirSync(root).some((name) => /-(?:wal|shm|journal)$/.test(name)),
		false,
	);
} finally {
	if (descriptor !== undefined) closeSync(descriptor);
	rmSync(root, { recursive: true, force: true });
}
