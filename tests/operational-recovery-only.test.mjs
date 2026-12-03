import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
	appendFileSync,
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createStore } from "../server/db.mjs";
import { createOperationalRecoveryOnlyRoot } from "../server/intake/operational-closed-recovery-root.mjs";
import * as operationalWorkspace from "../server/intake/operational-recovery-workspace.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { loadProtectedRecoveryCandidateFixture } from "./helpers/protected-recovery-candidate-fixture.mjs";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const { loadProtectedRecoveryCandidate } = operationalWorkspace;
const closed = {
	reconciliationRequired: true,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
	productionReady: false,
};

async function fixture({ alterManifest, alterDirty, alterMain } = {}) {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-recovery-only-")),
	);
	const sourceDirectory = join(parent, "source");
	const credentialDirectory = join(parent, "credentials");
	const workspaceRoot = join(parent, "workspaces");
	for (const directory of [sourceDirectory, credentialDirectory, workspaceRoot])
		mkdirSync(directory, { mode: 0o700 });
	const generationId = randomUUID();
	const mainPath = join(sourceDirectory, "main.sqlite");
	const spoolPath = join(sourceDirectory, "spool.sqlite");
	const dirtyPath = join(sourceDirectory, "generation.dirty");
	const store = createStore(mainPath);
	applyUp({
		db: store.db,
		databasePath: mainPath,
		migrations: await loadMigrations(),
		backupDirectory: join(parent, "migration-backups"),
		env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
	});
	store.db
		.prepare("INSERT INTO intake_replay_applied VALUES(?,?,?,?)")
		.run("install-a", "already", Buffer.from([1]), "2026-01-01T00:00:00.000Z");
	store.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
	store.db.close();
	alterMain?.(mainPath);
	const spool = new DatabaseSync(spoolPath);
	spool.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(spool);
	spool.exec("COMMIT");
	const insert = spool.prepare(
		"INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
	);
	const add = (rowId, key, epoch, state, fill) =>
		insert.run(
			rowId,
			"install-a",
			"tenant-a",
			generationId,
			"unsubscribe",
			"policy-a",
			Buffer.alloc(32, fill),
			Buffer.alloc(32, fill + 1),
			key,
			epoch,
			Buffer.alloc(12, fill),
			Buffer.from(`cipher-${rowId}`),
			Buffer.alloc(16, fill),
			`2026-01-0${fill}T00:00:00.000Z`,
			state,
		);
	add("pending", "key-a", "epoch-a", "pending", 1);
	add("applied", "key-a", "epoch-a", "applied", 2);
	add("quarantine", "missing-key", "old-epoch", "quarantine", 3);
	spool
		.prepare("INSERT INTO intake_spool_conflicts VALUES(?,?)")
		.run(Buffer.alloc(32, 1), "uncertain");
	spool.close();
	chmodSync(mainPath, 0o600);
	chmodSync(spoolPath, 0o600);
	const dirty = {
		boot: randomUUID(),
		generation: alterDirty ?? generationId,
		invocation: "a".repeat(32),
		v: 1,
	};
	writeFileSync(dirtyPath, `${JSON.stringify(dirty)}\n`, { mode: 0o600 });
	const manifest = {
		version: 1,
		installationId: "install-a",
		storeId: "spool-a",
		generationId,
		epochId: "epoch-a",
		policyVersion: "policy-a",
		rootDigest: "1".repeat(64),
		bindingDigest: "2".repeat(64),
		mainSha256: sha256(readFileSync(mainPath)),
		spoolSha256: sha256(readFileSync(spoolPath)),
		dirtySha256: sha256(readFileSync(dirtyPath)),
	};
	alterManifest?.(manifest);
	writeFileSync(
		join(credentialDirectory, "posta-recovery-manifest"),
		`${JSON.stringify(manifest)}\n`,
		{ mode: 0o400 },
	);
	chmodSync(credentialDirectory, 0o500);
	return {
		parent,
		sourceDirectory,
		credentialDirectory,
		workspaceRoot,
		mainPath,
		spoolPath,
		dirtyPath,
	};
}

function loadFixture(f) {
	return loadProtectedRecoveryCandidateFixture({
		sourceDirectory: f.sourceDirectory,
		credentialDirectory: f.credentialDirectory,
		workspaceRoot: f.workspaceRoot,
	});
}

function setProtectedGroupAccess(f) {
	for (const directory of [f.sourceDirectory, f.credentialDirectory])
		chmodSync(directory, 0o550);
	for (const path of [
		f.mainPath,
		f.spoolPath,
		f.dirtyPath,
		join(f.credentialDirectory, "posta-recovery-manifest"),
	])
		chmodSync(path, 0o440);
}

function cleanupFixture(f) {
	try {
		chmodSync(f.sourceDirectory, 0o700);
		chmodSync(f.credentialDirectory, 0o700);
		for (const path of [f.mainPath, f.spoolPath, f.dirtyPath])
			chmodSync(path, 0o600);
		chmodSync(join(f.credentialDirectory, "posta-recovery-manifest"), 0o600);
	} catch {}
	rmSync(f.parent, { recursive: true, force: true });
}

test("protected recovery copies are opaque and the root remains closed after inspection", async () => {
	const f = await fixture();
	try {
		const before = [f.mainPath, f.spoolPath, f.dirtyPath].map((path) =>
			sha256(readFileSync(path)),
		);
		const capability = loadFixture(f);
		assert.equal(JSON.stringify(capability), "{}");
		const root = createOperationalRecoveryOnlyRoot(capability);
		assert.deepEqual(root.status(), { phase: "NOT_STARTED", ...closed });
		const result = await root.start();
		assert.deepEqual(result, {
			phase: "COPY_INVENTORIED",
			observations: {
				pending: 1,
				applied: 1,
				quarantined: 1,
				conflicts: 1,
				mainApplied: 1,
				mainCatalogVersion: "0013",
				historicalKeyPairsRequired: 2,
				authorityBindingVerified: false,
				storeBindingVerified: false,
				replayAttempted: false,
				externalOutcomeConfirmed: false,
			},
			...closed,
		});
		assert.equal(Object.isFrozen(result), true);
		assert.equal(Object.isFrozen(result.observations), true);
		assert.deepEqual(
			[f.mainPath, f.spoolPath, f.dirtyPath].map((path) =>
				sha256(readFileSync(path)),
			),
			before,
		);
		const workspaces = readdirSync(f.workspaceRoot);
		assert.equal(workspaces.length, 1);
		const workspace = join(f.workspaceRoot, workspaces[0]);
		assert.equal(
			readFileSync(join(workspace, "reconciliation.required"), "utf8"),
			"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V1\n",
		);
		assert.equal(
			readFileSync(join(workspace, "generation.dirty"), "utf8"),
			readFileSync(f.dirtyPath, "utf8"),
		);
		assert.deepEqual(await root.stopAndWait(), {
			phase: "STOPPED",
			observations: { replayAttempted: false, externalOutcomeConfirmed: false },
			...closed,
		});
	} finally {
		cleanupFixture(f);
	}
});

test("loader rejects hash drift, dirty generation drift and active SQLite sidecars", async () => {
	const fixtures = [
		await fixture({
			alterManifest: (manifest) => {
				manifest.spoolSha256 = "f".repeat(64);
			},
		}),
		await fixture({ alterDirty: randomUUID() }),
		await fixture(),
	];
	try {
		writeFileSync(`${fixtures[2].spoolPath}-wal`, "active", { mode: 0o600 });
		for (const f of fixtures)
			assert.throws(() => loadFixture(f), /candidate unavailable/);
	} finally {
		for (const f of fixtures) cleanupFixture(f);
	}
});

test("empty, partial and checksum-divergent main catalogs remain closed", async () => {
	const fixtures = [
		await fixture({
			alterMain(path) {
				rmSync(path);
				const db = new DatabaseSync(path);
				db.exec("PRAGMA user_version=1");
				db.close();
				chmodSync(path, 0o600);
			},
		}),
		await fixture({
			alterMain(path) {
				const db = new DatabaseSync(path);
				db.exec("DROP TABLE contacts");
				db.close();
			},
		}),
		await fixture({
			alterMain(path) {
				const db = new DatabaseSync(path);
				db.prepare(
					"UPDATE schema_migrations SET checksum=? WHERE id='0010'",
				).run("0".repeat(64));
				db.close();
			},
		}),
	];
	try {
		for (const f of fixtures) {
			const root = createOperationalRecoveryOnlyRoot(loadFixture(f));
			await assert.rejects(root.start(), /recovery-only unavailable/);
			assert.deepEqual(root.status(), {
				phase: "COPY_RECONCILIATION_BLOCKED",
				observations: {
					replayAttempted: false,
					externalOutcomeConfirmed: false,
				},
				...closed,
			});
		}
	} finally {
		for (const f of fixtures) cleanupFixture(f);
	}
});

test("workspace byte or inode drift blocks inspection and leaves the dirty workspace", async () => {
	const f = await fixture();
	try {
		const capability = loadFixture(f);
		const [directory] = readdirSync(f.workspaceRoot);
		appendFileSync(
			join(f.workspaceRoot, directory, "spool.sqlite"),
			Buffer.from([0]),
		);
		const root = createOperationalRecoveryOnlyRoot(capability);
		await assert.rejects(root.start(), /recovery-only unavailable/);
		assert.deepEqual(root.status(), {
			phase: "COPY_RECONCILIATION_BLOCKED",
			observations: { replayAttempted: false, externalOutcomeConfirmed: false },
			...closed,
		});
		assert.equal(readdirSync(f.workspaceRoot).length, 1);
		assert.equal(
			readFileSync(
				join(f.workspaceRoot, directory, "reconciliation.required"),
				"utf8",
			),
			"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V1\n",
		);
	} finally {
		cleanupFixture(f);
	}
});

test("same-byte inode replacement blocks inspection", async () => {
	const f = await fixture();
	try {
		const capability = loadFixture(f);
		const [directory] = readdirSync(f.workspaceRoot);
		const workspace = join(f.workspaceRoot, directory);
		const spoolPath = join(workspace, "spool.sqlite");
		const replacement = join(workspace, "replacement.sqlite");
		writeFileSync(replacement, readFileSync(spoolPath), { mode: 0o600 });
		renameSync(replacement, spoolPath);
		const root = createOperationalRecoveryOnlyRoot(capability);
		await assert.rejects(root.start(), /recovery-only unavailable/);
		assert.deepEqual(root.status(), {
			phase: "COPY_RECONCILIATION_BLOCKED",
			observations: { replayAttempted: false, externalOutcomeConfirmed: false },
			...closed,
		});
	} finally {
		cleanupFixture(f);
	}
});

test("source replacement after copy blocks inventory and preserves the private workspace", async () => {
	const f = await fixture();
	try {
		const capability = loadFixture(f);
		const replacement = join(f.sourceDirectory, "source-replacement.sqlite");
		writeFileSync(replacement, readFileSync(f.mainPath), { mode: 0o600 });
		renameSync(replacement, f.mainPath);
		const root = createOperationalRecoveryOnlyRoot(capability);
		await assert.rejects(root.start(), /recovery-only unavailable/);
		assert.deepEqual(root.status(), {
			phase: "COPY_RECONCILIATION_BLOCKED",
			observations: { replayAttempted: false, externalOutcomeConfirmed: false },
			...closed,
		});
		assert.equal(readdirSync(f.workspaceRoot).length, 1);
	} finally {
		cleanupFixture(f);
	}
});

test("non-private source and writable credential permissions are rejected", async () => {
	const fixtures = [await fixture(), await fixture(), await fixture()];
	try {
		chmodSync(fixtures[0].sourceDirectory, 0o750);
		chmodSync(fixtures[1].spoolPath, 0o640);
		chmodSync(
			join(fixtures[2].credentialDirectory, "posta-recovery-manifest"),
			0o600,
		);
		for (const f of fixtures)
			assert.throws(() => loadFixture(f), /candidate unavailable/);
	} finally {
		for (const f of fixtures) cleanupFixture(f);
	}
});

test("systemd credential copy is read-only and rejects writable, world-readable or symlinked inputs", async () => {
	const fixtures = [
		await fixture(),
		await fixture(),
		await fixture(),
		await fixture(),
	];
	try {
		const valid = createOperationalRecoveryOnlyRoot(loadFixture(fixtures[0]));
		assert.equal((await valid.start()).phase, "COPY_INVENTORIED");
		chmodSync(fixtures[1].credentialDirectory, 0o700);
		assert.throws(() => loadFixture(fixtures[1]), /candidate unavailable/);
		chmodSync(
			join(fixtures[2].credentialDirectory, "posta-recovery-manifest"),
			0o404,
		);
		assert.throws(() => loadFixture(fixtures[2]), /candidate unavailable/);
		const manifest = join(
			fixtures[3].credentialDirectory,
			"posta-recovery-manifest",
		);
		const target = join(fixtures[3].credentialDirectory, "manifest.real");
		chmodSync(fixtures[3].credentialDirectory, 0o700);
		renameSync(manifest, target);
		symlinkSync(target, manifest);
		chmodSync(fixtures[3].credentialDirectory, 0o500);
		assert.throws(() => loadFixture(fixtures[3]), /candidate unavailable/);
	} finally {
		for (const f of fixtures) cleanupFixture(f);
	}
});

test("service-group read access works while wrong gid, group write and world access fail closed", async () => {
	const fixtures = [
		await fixture(),
		await fixture(),
		await fixture(),
		await fixture(),
	];
	try {
		for (const f of fixtures) setProtectedGroupAccess(f);
		const config = (f) => ({
			sourceDirectory: f.sourceDirectory,
			credentialDirectory: f.credentialDirectory,
			workspaceRoot: f.workspaceRoot,
		});
		const capability = loadProtectedRecoveryCandidateFixture(
			config(fixtures[0]),
			{ groupReadable: true },
		);
		const root = createOperationalRecoveryOnlyRoot(capability);
		assert.equal((await root.start()).phase, "COPY_INVENTORIED");
		assert.throws(
			() =>
				loadProtectedRecoveryCandidateFixture(config(fixtures[1]), {
					groupReadable: true,
					protectedGroup: process.getgid() + 1,
				}),
			/candidate unavailable/,
		);
		chmodSync(fixtures[2].sourceDirectory, 0o570);
		assert.throws(
			() =>
				loadProtectedRecoveryCandidateFixture(config(fixtures[2]), {
					groupReadable: true,
				}),
			/candidate unavailable/,
		);
		chmodSync(fixtures[3].sourceDirectory, 0o555);
		assert.throws(
			() =>
				loadProtectedRecoveryCandidateFixture(config(fixtures[3]), {
					groupReadable: true,
				}),
			/candidate unavailable/,
		);
	} finally {
		for (const f of fixtures) cleanupFixture(f);
	}
});

test("capabilities are single-use and production loader inputs stay closed", async () => {
	const f = await fixture();
	try {
		const capability = loadFixture(f);
		createOperationalRecoveryOnlyRoot(capability);
		assert.throws(
			() => createOperationalRecoveryOnlyRoot(capability),
			/recovery-only unavailable/,
		);
		assert.throws(
			() => loadProtectedRecoveryCandidate(),
			/candidate unavailable/,
		);
	} finally {
		cleanupFixture(f);
	}
});

test("operational workspace surface has no configurable fixture export and refuses root euid", () => {
	assert.deepEqual(Object.keys(operationalWorkspace).sort(), [
		"inspectProtectedRecoveryWorkspace",
		"loadProtectedRecoveryCandidate",
		"openProtectedRecoveryWorkspace",
	]);
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const originals = {
		argv: [...process.argv],
		NODE_ENV: process.env.NODE_ENV,
		CREDENTIALS_DIRECTORY: process.env.CREDENTIALS_DIRECTORY,
		SYSTEMD_EXEC_PID: process.env.SYSTEMD_EXEC_PID,
		INVOCATION_ID: process.env.INVOCATION_ID,
		geteuid: process.geteuid,
		getegid: process.getegid,
		getuid: process.getuid,
		getgid: process.getgid,
	};
	try {
		Object.defineProperty(process, "platform", {
			configurable: true,
			value: "linux",
		});
		Object.assign(process.env, {
			NODE_ENV: "production",
			CREDENTIALS_DIRECTORY:
				"/run/credentials/posta-coordinator-recovery-only.service",
			SYSTEMD_EXEC_PID: String(process.pid),
			INVOCATION_ID: "a".repeat(32),
		});
		process.argv.splice(
			0,
			process.argv.length,
			process.execPath,
			"recovery-only",
		);
		process.geteuid = () => 0;
		process.getegid = () => 20;
		process.getuid = () => 0;
		process.getgid = () => 20;
		assert.throws(
			() => loadProtectedRecoveryCandidate(),
			/candidate unavailable/,
		);
	} finally {
		Object.defineProperty(process, "platform", platform);
		for (const [key, value] of Object.entries(originals)) {
			if (key === "argv") process.argv.splice(0, process.argv.length, ...value);
			else if (["geteuid", "getegid", "getuid", "getgid"].includes(key))
				process[key] = value;
			else if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
});

const activeUnit = (text) =>
	text
		.split(/\r?\n/)
		.filter((line) => line && !line.startsWith("#"))
		.join("\n");
const unitProperty = (text, name) =>
	activeUnit(text)
		.split("\n")
		.filter((line) => line.startsWith(`${name}=`))
		.map((line) => line.slice(name.length + 1));

test("recovery-only entrypoint is fixed, silent and fails closed outside its systemd unit", () => {
	const source = readFileSync(
		"scripts/posta-coordinator-recovery-only.mjs",
		"utf8",
	);
	assert.match(source, /loadProtectedRecoveryCandidate\(\)/);
	assert.match(source, /createOperationalRecoveryOnlyRoot\(capability\)/);
	assert.match(source, /result\.phase !== "COPY_INVENTORIED"/);
	assert.doesNotMatch(source, /console\.|stdout|stderr|process\.argv\[/);
	for (const forbidden of [
		"DynamoDB",
		"SES",
		"SQS",
		"fetch(",
		"deleteMessage",
	]) {
		assert.equal(source.includes(forbidden), false, forbidden);
	}
	const child = spawnSync(
		process.execPath,
		["scripts/posta-coordinator-recovery-only.mjs"],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, NODE_ENV: "production" },
		},
	);
	assert.equal(child.status, 1);
	assert.equal(child.stdout, "");
	assertEmptyOrSqliteRuntimeWarning(child.stderr);
});

test("recovery-only unit is manual, nonroot, networkless and isolated from operational authority", () => {
	const unit = readFileSync(
		"infra/aws/candidates/paired/posta-coordinator-recovery-only.service",
		"utf8",
	);
	const active = activeUnit(unit);
	assert.equal(active.includes("[Install]"), false);
	assert.deepEqual(unitProperty(unit, "Type"), ["oneshot"]);
	assert.deepEqual(unitProperty(unit, "User"), ["posta-recovery"]);
	assert.deepEqual(unitProperty(unit, "Group"), ["posta-recovery"]);
	assert.deepEqual(unitProperty(unit, "Environment"), ["NODE_ENV=production"]);
	assert.deepEqual(unitProperty(unit, "ExecStart"), [
		"/opt/posta/current/bin/node /opt/posta/current/scripts/posta-coordinator-recovery-only.mjs",
	]);
	assert.deepEqual(unitProperty(unit, "LoadCredential"), [
		"posta-recovery-manifest:/etc/posta/recovery/posta-recovery-manifest.json",
	]);
	assert.deepEqual(unitProperty(unit, "PrivateNetwork"), ["yes"]);
	assert.deepEqual(unitProperty(unit, "RestrictAddressFamilies"), ["AF_UNIX"]);
	assert.deepEqual(unitProperty(unit, "ReadOnlyPaths"), [
		"/var/lib/posta-recovery/candidate",
	]);
	assert.deepEqual(unitProperty(unit, "ReadWritePaths"), [
		"/var/lib/posta-recovery/workspaces",
	]);
	assert.deepEqual(unitProperty(unit, "InaccessiblePaths"), [
		"-/opt/posta/data -/var/lib/posta-coordinator -/etc/posta/credentials",
	]);
	assert.deepEqual(unitProperty(unit, "CapabilityBoundingSet"), [""]);
	assert.deepEqual(unitProperty(unit, "AmbientCapabilities"), [""]);
	assert.deepEqual(unitProperty(unit, "NoNewPrivileges"), ["yes"]);
	assert.deepEqual(unitProperty(unit, "ProtectSystem"), ["strict"]);
	assert.deepEqual(unitProperty(unit, "ProtectHome"), ["yes"]);
	assert.deepEqual(unitProperty(unit, "Restart"), ["no"]);
	assert.deepEqual(unitProperty(unit, "KillMode"), ["control-group"]);
	const unset = unitProperty(unit, "UnsetEnvironment").join(" ");
	for (const name of [
		"AWS_ACCESS_KEY_ID",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_SESSION_TOKEN",
		"AWS_PROFILE",
		"AWS_CONTAINER_CREDENTIALS_FULL_URI",
		"AWS_WEB_IDENTITY_TOKEN_FILE",
		"AWS_ROLE_ARN",
	]) {
		assert.equal(unset.split(" ").includes(name), true, name);
	}
	assert.equal(
		/SEND_ENABLED|TEST_SEND_ENABLED|SES_|SQS|DynamoDB/.test(active),
		false,
	);
});

test("disposable systemd fixture exercises the loaded sandbox and fails on weakened source permissions", () => {
	const fixture = readFileSync(
		"tests/linux/run-recovery-only-systemd-fixture.sh",
		"utf8",
	);
	assert.match(fixture, /cat \/proc\/1\/comm/);
	assert.match(fixture, /mount --make-shared \/run/);
	assert.match(fixture, /systemd-analyze verify/);
	assert.match(fixture, /systemctl show -P PrivateNetwork/);
	assert.match(fixture, /credential\.stat/);
	assert.match(fixture, /sha256sum \/var\/lib\/posta-recovery\/candidate/);
	assert.match(
		fixture,
		/chmod 0460 \/var\/lib\/posta-recovery\/candidate\/spool\.sqlite/,
	);
	assert.match(fixture, /recovery-only accepted a group-writable source/);
	const helper = readFileSync(
		"tests/helpers/prepare-recovery-only-systemd-fixture.mjs",
		"utf8",
	);
	assert.match(helper, /POSTA_RECOVERY_FIXTURE !== "1"/);
	assert.match(helper, /disposable-recovery-only/);
	assert.match(helper, /SEND_ENABLED: "false"/);
	assert.match(helper, /TEST_SEND_ENABLED: "false"/);
	const entrypointFixture = readFileSync(
		"tests/linux/run-recovery-only-entrypoint-fixture.sh",
		"utf8",
	);
	assert.match(entrypointFixture, /credential\.stat/);
	assert.match(entrypointFixture, /test -r/);
	assert.match(entrypointFixture, /test ! -w/);
	assert.match(entrypointFixture, /exec \/usr\/local\/bin\/node/);
});
