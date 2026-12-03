import { supportedApplicationSchema } from "../supported-application-schema.mjs";
// Fixed production loader for the permanently closed operational generation.
// Only the coordinator identity may open the two reviewed SQLite stores. The
// loader validates them and forces query_only; it exposes no path or DB handle.
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inspectDatabase, loadMigrations } from "../migrations/runner.mjs";
import { verifyManagedSpoolSchema } from "./spool-schema.mjs";

const mainPath = "/opt/posta/data/posta.db";
const spoolPath = "/var/lib/posta-coordinator/spool.db";
const mainDirectory = "/opt/posta/data";
const spoolDirectory = "/var/lib/posta-coordinator";
const capabilities = new WeakMap();
const unavailable = () =>
	new Error("operational closed generation unavailable");

function assertProductionIdentity() {
	const uid = process.getuid?.();
	const euid = process.geteuid?.();
	const gid = process.getgid?.();
	const egid = process.getegid?.();
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_CLOSED_ROLE !== "coordinator" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.argv.length !== 2 ||
		![uid, euid, gid, egid].every(
			(value) => Number.isSafeInteger(value) && value > 0,
		) ||
		uid !== euid ||
		gid !== egid ||
		Object.entries(process.env).some(
			([name, value]) =>
				Boolean(value) &&
				(name.startsWith("AWS_") ||
					name.startsWith("SES_") ||
					name.startsWith("SQS_") ||
					["SEND_ENABLED", "TEST_SEND_ENABLED", "EMAIL_PROVIDER"].includes(
						name,
					)),
		)
	)
		throw unavailable();
	return Object.freeze({ uid, gid });
}

function assertDirectory(path, identity) {
	const stat = lstatSync(path);
	if (
		!stat.isDirectory() ||
		stat.uid !== identity.uid ||
		stat.gid !== identity.gid ||
		(stat.mode & 0o777) !== 0o750 ||
		realpathSync(path) !== path
	)
		throw unavailable();
	return stat;
}

function assertDatabaseFile(path, identity) {
	const stat = lstatSync(path);
	if (
		!stat.isFile() ||
		stat.nlink !== 1 ||
		stat.uid !== identity.uid ||
		stat.gid !== identity.gid ||
		(stat.mode & 0o777) !== 0o640 ||
		stat.size < 1 ||
		realpathSync(path) !== path
	)
		throw unavailable();
	return stat;
}

const stable = (before, after) =>
	[
		"dev",
		"ino",
		"uid",
		"gid",
		"mode",
		"nlink",
		"size",
		"mtimeMs",
		"ctimeMs",
	].every((field) => before[field] === after[field]);

function assertNoSidecars(path) {
	for (const suffix of ["-wal", "-shm", "-journal"]) {
		try {
			lstatSync(`${path}${suffix}`);
			throw unavailable();
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
	}
}

function databaseDigest(path, identity) {
	const expected = assertDatabaseFile(path, identity);
	const fd = openSync(
		path,
		constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC,
	);
	try {
		const before = fstatSync(fd);
		if (!stable(expected, before)) throw unavailable();
		const digest = createHash("sha256");
		const chunk = Buffer.allocUnsafe(65_536);
		let total = 0;
		while (true) {
			const count = readSync(fd, chunk, 0, chunk.length, null);
			if (!count) break;
			digest.update(chunk.subarray(0, count));
			total += count;
		}
		chunk.fill(0);
		const after = fstatSync(fd);
		const current = lstatSync(path);
		if (
			total !== before.size ||
			!stable(before, after) ||
			!stable(before, current)
		)
			throw unavailable();
		return Object.freeze({ stat: before, sha256: digest.digest("hex") });
	} finally {
		closeSync(fd);
	}
}

function assertConnection(db, path) {
	const files = db.prepare("PRAGMA database_list").all();
	if (
		files.length !== 1 ||
		files[0].name !== "main" ||
		realpathSync(files[0].file) !== path
	)
		throw unavailable();
	db.exec(
		"PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA query_only=ON",
	);
	if (
		db.prepare("PRAGMA query_only").get()?.query_only !== 1 ||
		db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
		db.prepare("PRAGMA integrity_check").all().length !== 1 ||
		Object.values(db.prepare("PRAGMA integrity_check").get() ?? {})[0] !==
			"ok" ||
		db.prepare("PRAGMA foreign_key_check").get() !== undefined
	)
		throw unavailable();
}

export async function loadOperationalClosedGenerationCapability() {
	const identity = assertProductionIdentity();
	const mainDirectoryStat = assertDirectory(mainDirectory, identity);
	const spoolDirectoryStat = assertDirectory(spoolDirectory, identity);
	assertNoSidecars(mainPath);
	assertNoSidecars(spoolPath);
	const mainEntry = databaseDigest(mainPath, identity);
	const spoolEntry = databaseDigest(spoolPath, identity);
	let main;
	let spool;
	try {
		main = new DatabaseSync(mainPath, { readOnly: true });
		spool = new DatabaseSync(spoolPath, { readOnly: true });
		assertConnection(main, mainPath);
		assertConnection(spool, spoolPath);
		main.exec("BEGIN");
		try {
			const status = inspectDatabase(main, await loadMigrations(), {});
			if (
				!supportedApplicationSchema(status)
			)
				throw unavailable();
			main.exec("ROLLBACK");
		} catch (error) {
			if (main.isTransaction) main.exec("ROLLBACK");
			throw error;
		}
		spool.exec("BEGIN");
		try {
			verifyManagedSpoolSchema(spool);
			spool.exec("ROLLBACK");
		} catch (error) {
			if (spool.isTransaction) spool.exec("ROLLBACK");
			throw error;
		}
		assertNoSidecars(mainPath);
		assertNoSidecars(spoolPath);
		if (
			!stable(mainDirectoryStat, lstatSync(mainDirectory)) ||
			!stable(spoolDirectoryStat, lstatSync(spoolDirectory)) ||
			!stable(mainEntry.stat, assertDatabaseFile(mainPath, identity)) ||
			!stable(spoolEntry.stat, assertDatabaseFile(spoolPath, identity))
		)
			throw unavailable();
		const mainAfter = databaseDigest(mainPath, identity);
		const spoolAfter = databaseDigest(spoolPath, identity);
		if (
			mainAfter.sha256 !== mainEntry.sha256 ||
			spoolAfter.sha256 !== spoolEntry.sha256 ||
			!stable(mainAfter.stat, mainEntry.stat) ||
			!stable(spoolAfter.stat, spoolEntry.stat)
		)
			throw unavailable();
		const capability = Object.freeze(Object.create(null));
		capabilities.set(capability, {
			main,
			spool,
			mainSha256: mainEntry.sha256,
			spoolSha256: spoolEntry.sha256,
			consumed: false,
		});
		return capability;
	} catch {
		try {
			spool?.close();
		} catch {}
		try {
			main?.close();
		} catch {}
		throw unavailable();
	}
}

export function consumeOperationalClosedGenerationCapability(capability) {
	const state = capabilities.get(capability);
	if (!state || state.consumed) throw unavailable();
	state.consumed = true;
	capabilities.delete(capability);
	let closed = false;
	return Object.freeze({
		close() {
			if (closed) return;
			closed = true;
			try {
				state.spool.close();
			} finally {
				state.main.close();
			}
		},
	});
}
