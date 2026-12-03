import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as publicSurface from "../server/intake/operational-recovery-generation-genesis-cold-loader.mjs";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

const {
	loadOperationalRecoveryGenerationGenesisColdV2,
	operationalRecoveryGenerationGenesisColdV2ProductionIdentity,
} = publicSurface;

const activeUnit = (text) =>
	text
		.split(/\r?\n/)
		.filter((line) => line && !line.startsWith("#"))
		.join("\n");
const property = (text, name) =>
	activeUnit(text)
		.split("\n")
		.filter((line) => line.startsWith(`${name}=`))
		.map((line) => line.slice(name.length + 1));

test("generation-genesis production identity is fixed and issuer is zero-argument fail-closed", async () => {
	assert.deepEqual(Object.keys(publicSurface).sort(), [
		"inspectOperationalRecoveryGenerationGenesisColdV2",
		"loadOperationalRecoveryGenerationGenesisColdV2",
		"operationalRecoveryGenerationGenesisColdV2ProductionIdentity",
	]);
	const identity =
		operationalRecoveryGenerationGenesisColdV2ProductionIdentity();
	assert.deepEqual(identity, {
		unit: "posta-coordinator-recovery-generation-genesis-cold-v2.service",
		installationRoot: "/var/lib/posta-recovery/generation-genesis-v2",
		credentialDirectory:
			"/run/credentials/posta-coordinator-recovery-generation-genesis-cold-v2.service",
		referenceCredential: "posta-recovery-generation-genesis-phase-ref",
		mainIntegrityKeyCredential: "posta-recovery-generation-main-journal-key-v2",
		spoolIntegrityKeyCredential:
			"posta-recovery-generation-spool-journal-key-v2",
		maxRows: 1_000_000,
		maxBytes: 536_870_912,
		maxJournalEntries: 10_000_000,
	});
	await assert.rejects(
		loadOperationalRecoveryGenerationGenesisColdV2({}),
		/unavailable/,
	);
	await assert.rejects(
		loadOperationalRecoveryGenerationGenesisColdV2(),
		/unavailable/,
	);
});

test("generation-genesis entrypoint proves cold facts while all 17 gates stay closed", () => {
	const source = readFileSync(
		"scripts/posta-coordinator-recovery-generation-genesis-cold-v2.mjs",
		"utf8",
	);
	assert.match(
		source,
		/await loadOperationalRecoveryGenerationGenesisColdV2\(\)/,
	);
	assert.match(
		source,
		/inspectOperationalRecoveryGenerationGenesisColdV2\(capability\)/,
	);
	for (const fact of [
		"phaseSealValidated !== true",
		"mainJournalVerified !== true",
		"spoolJournalVerified !== true",
		"generationGenesesInstalled !== true",
		"generationColdReopened !== true",
	])
		assert.equal(source.includes(fact), true, fact);
	for (const gate of [
		"generationPackageBound",
		"finalSealProduced",
		"stagingPackageBound",
		"physicalTableBound",
		"authorityCurrent",
		"authorityHeadVerified",
		"recoveryValidated",
		"recoveryPermitted",
		"activationPermitted",
		"clean",
		"admission",
		"ack",
		"deletePermitted",
		"retryPermitted",
		"send",
		"production",
		"productionReady",
	])
		assert.equal(source.includes(`result.${gate} !== false`), true, gate);
	assert.doesNotMatch(
		source,
		/Fixture|console\.|stdout|stderr|process\.argv\[/,
	);
	for (const forbidden of ["DynamoDB", "SES", "SQS", "fetch(", "deleteMessage"])
		assert.equal(source.includes(forbidden), false, forbidden);
	const child = spawnSync(
		process.execPath,
		["scripts/posta-coordinator-recovery-generation-genesis-cold-v2.mjs"],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, NODE_ENV: "production" },
			timeout: 5000,
		},
	);
	assert.equal(child.status, 1);
	assert.equal(child.stdout, "");
	assertEmptyOrSqliteRuntimeWarning(child.stderr);
});

test("generation-genesis cold unit is manual, content-addressed, read-only and networkless", () => {
	const unit = readFileSync(
		"infra/aws/candidates/paired/posta-coordinator-recovery-generation-genesis-cold-v2.service",
		"utf8",
	);
	const active = activeUnit(unit);
	assert.match(unit, /canonical root-owned credential selects one exact/);
	assert.equal(active.includes("[Install]"), false);
	assert.equal(/ConditionPath/.test(active), false);
	assert.deepEqual(property(unit, "Type"), ["oneshot"]);
	assert.deepEqual(property(unit, "User"), ["posta-recovery"]);
	assert.deepEqual(property(unit, "Group"), ["posta-recovery"]);
	assert.deepEqual(property(unit, "Environment"), ["NODE_ENV=production"]);
	assert.deepEqual(property(unit, "ExecStart"), [
		"/usr/bin/python3 -I -B /opt/posta/libexec/posta-generation-genesis-cold-openat.py",
	]);
	assert.deepEqual(property(unit, "LoadCredential"), [
		"posta-recovery-generation-genesis-release-selection:/etc/posta/recovery/posta-recovery-generation-genesis-release-selection.json",
		"posta-recovery-generation-genesis-phase-ref:/etc/posta/recovery/posta-recovery-generation-genesis-phase-ref.json",
	]);
	assert.deepEqual(property(unit, "LoadCredentialEncrypted"), [
		"posta-recovery-generation-main-journal-key-v2:/etc/posta/recovery/posta-recovery-generation-main-journal-key-v2.cred",
		"posta-recovery-generation-spool-journal-key-v2:/etc/posta/recovery/posta-recovery-generation-spool-journal-key-v2.cred",
	]);
	assert.deepEqual(property(unit, "PrivateNetwork"), ["yes"]);
	assert.deepEqual(property(unit, "RestrictAddressFamilies"), ["AF_UNIX"]);
	assert.deepEqual(property(unit, "ReadOnlyPaths"), [
		"/var/lib/posta-recovery/generation-genesis-v2",
		"/opt/posta/releases/operational-recovery-generation-genesis-cold-v2",
		"/opt/posta/libexec/posta-generation-genesis-cold-openat.py",
		"/etc/systemd/system/posta-coordinator-recovery-generation-genesis-cold-v2.service",
	]);
	assert.deepEqual(property(unit, "CapabilityBoundingSet"), [""]);
	assert.deepEqual(property(unit, "AmbientCapabilities"), [""]);
	assert.deepEqual(property(unit, "NoNewPrivileges"), ["yes"]);
	assert.deepEqual(property(unit, "ProtectSystem"), ["strict"]);
	assert.deepEqual(property(unit, "Restart"), ["no"]);
	assert.equal(property(unit, "ReadWritePaths").length, 0);
	const unset = property(unit, "UnsetEnvironment").join(" ").split(" ");
	for (const name of [
		"AWS_ACCESS_KEY_ID",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_SESSION_TOKEN",
		"AWS_PROFILE",
		"AWS_CONTAINER_CREDENTIALS_FULL_URI",
		"AWS_WEB_IDENTITY_TOKEN_FILE",
		"AWS_ROLE_ARN",
		"SEND_ENABLED",
		"TEST_SEND_ENABLED",
	])
		assert.equal(unset.includes(name), true, name);
	assert.equal(/DynamoDB|SES_|SQS/.test(active), false);
	assert.equal(active.includes("/opt/posta/current"), false);
});

test("openat launcher validates canonical selection and execs pinned release descriptors", () => {
	const source = readFileSync(
		"scripts/posta-generation-genesis-cold-openat.py",
		"utf8",
	);
	for (const marker of [
		"dir_fd=parent",
		"os.O_NOFOLLOW",
		"os.O_DIRECTORY",
		"os.O_CLOEXEC",
		"os.dup2",
		"os.execve",
		"FD_INSTALLATION_ROOT = 3",
		"FD_NODE = 19",
		"FD_BUNDLE = 20",
		"FD_LAST = 20",
		"prepare_release_contract(",
		"revalidate_release_contract(",
		"_open_root_owned_directory(RELEASES_ROOT, 0o555)",
		"info.st_uid != 0",
		"stat.S_IMODE(info.st_mode) & 0o022",
		"POSTA_GENERATION_GENESIS_COLD_RELEASE_SELECTION_V1",
		"unitSha256",
		"FIXED_UNIT",
		"SYSTEMD_DROPIN_ROOTS",
		'"/etc/systemd/system"',
		'"/run/systemd/system"',
		'"/etc/systemd/system.control"',
		'"/run/systemd/system.control"',
		'"/etc/systemd/system.attached"',
		'"/run/systemd/system.attached"',
		'"/run/systemd/transient"',
		"UNIT_DROPIN_NAMES",
		'"service.d"',
		'}-.service.d"',
		"assert_no_unit_overrides(",
		"Effective manager properties",
		"release-manifest.json",
		"/proc/self/exe",
		"/proc/self/fd/{FD_NODE}",
		"/proc/self/fd/{FD_BUNDLE}",
		"/opt/posta/releases/operational-recovery-generation-genesis-cold-v2",
	])
		assert.equal(source.includes(marker), true, marker);
	assert.doesNotMatch(source, /argparse|sys\.argv\[1\]|print\(|console\./);
	assert.equal(source.includes("/opt/posta/current"), false);
});

test("production loader consumes inherited descriptors and immutable read-only SQLite", () => {
	const source = readFileSync(
		"server/intake/operational-recovery-generation-genesis-cold-loader-v2.mjs",
		"utf8",
	);
	for (const marker of [
		"const inherited = Object.freeze",
		"fstatSync(fd)",
		"readSync(fd, bytes",
		"/proc/self/fd/",
		"inherited.installationRoot",
		"inherited.candidate",
		"names[key]",
		"mode=ro&immutable=1",
		"PRAGMA query_only=ON",
		"productionDescriptorConfig()",
	])
		assert.equal(source.includes(marker), true, marker);
	assert.equal(source.includes("function productionConfig()"), false);
});

test("inherited SQLite fixture is read-only immutable and creates no sidecars", {
	skip: process.platform !== "linux" ? "requires Linux /proc/self/fd" : false,
}, () => {
	const fixture = "tests/linux/verify-generation-genesis-inherited-sqlite.mjs";
	const source = readFileSync(fixture, "utf8");
	for (const marker of [
		"file:/proc/self/fd/3?mode=ro&immutable=1",
		"INSERT INTO fixture VALUES('write')",
		"/-(?:wal|shm|journal)$/",
		'stdio: ["ignore", "pipe", "pipe", descriptor]',
	])
		assert.equal(source.includes(marker), true, marker);
	const child = spawnSync(process.execPath, [fixture], {
		cwd: process.cwd(),
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout, "");
});

test("Linux executes selected Node and the ESM bundle through FDs 19 and 20", {
	skip: process.platform !== "linux" ? "requires Linux /proc/self/fd" : false,
}, () => {
	const fixture = "tests/linux/verify-generation-genesis-release-fd-exec.py";
	const source = readFileSync(fixture, "utf8");
	for (const marker of [
		"FD_NODE = 19",
		"FD_BUNDLE = 20",
		"os.dup2",
		"inheritable=True",
		'f"/proc/self/fd/{FD_NODE}"',
		'f"/proc/self/fd/{FD_BUNDLE}"',
		"os.execve(",
	])
		assert.equal(source.includes(marker), true, marker);
	const child = spawnSync("python3", [fixture, process.execPath], {
		cwd: process.cwd(),
		encoding: "utf8",
		timeout: 15_000,
	});
	assert.equal(child.status, 0, child.stderr);
	assert.equal(child.stdout, "");
	assert.equal(child.stderr, "");
});
