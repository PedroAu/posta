import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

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

test("staging V2 entrypoint cold-validates a sealed package and fails silently outside systemd", () => {
	const source = readFileSync(
		"scripts/posta-coordinator-recovery-staging-v2-only.mjs",
		"utf8",
	);
	assert.match(source, /loadOperationalRecoveryStagingV2\(\)/);
	assert.match(source, /claimOperationalRecoveryStagingV2\(capability\)/);
	assert.match(source, /inspectOperationalRecoveryStagingV2\(session\)/);
	assert.match(source, /historicalArtifactBindingVerified !== true/);
	assert.match(source, /productionReady !== false/);
	assert.doesNotMatch(source, /stageOperationalRecoveryV2/);
	assert.doesNotMatch(source, /console\.|stdout|stderr|process\.argv\[/);
	for (const forbidden of ["DynamoDB", "SES", "SQS", "fetch(", "deleteMessage"])
		assert.equal(source.includes(forbidden), false, forbidden);
	const child = spawnSync(
		process.execPath,
		["scripts/posta-coordinator-recovery-staging-v2-only.mjs"],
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

test("staging V2 unit is manual, read-only, networkless and cannot materialize staging", () => {
	const unit = readFileSync(
		"infra/aws/candidates/paired/posta-coordinator-recovery-staging-v2-only.service",
		"utf8",
	);
	const active = activeUnit(unit);
	assert.equal(active.includes("[Install]"), false);
	assert.equal(/ConditionPath/.test(active), false);
	assert.deepEqual(unitProperty(unit, "Type"), ["oneshot"]);
	assert.deepEqual(unitProperty(unit, "User"), ["posta-recovery"]);
	assert.deepEqual(unitProperty(unit, "Group"), ["posta-recovery"]);
	assert.deepEqual(unitProperty(unit, "Environment"), ["NODE_ENV=production"]);
	assert.deepEqual(unitProperty(unit, "ExecStart"), [
		"/opt/posta/current/bin/node /opt/posta/current/scripts/posta-coordinator-recovery-staging-v2-only.mjs",
	]);
	assert.deepEqual(unitProperty(unit, "LoadCredential"), [
		"posta-recovery-staging-ref:/etc/posta/recovery/posta-recovery-staging-ref.json",
	]);
	assert.deepEqual(unitProperty(unit, "PrivateNetwork"), ["yes"]);
	assert.deepEqual(unitProperty(unit, "Requires"), [
		"posta-coordinator-recovery-staging-v2-publish.service",
	]);
	assert.deepEqual(unitProperty(unit, "After"), [
		"posta-coordinator-recovery-staging-v2-publish.service",
	]);
	assert.deepEqual(unitProperty(unit, "RestrictAddressFamilies"), ["AF_UNIX"]);
	assert.deepEqual(unitProperty(unit, "ReadOnlyPaths"), [
		"/var/lib/posta-recovery/archives /var/lib/posta-recovery/workspaces-v2 /var/lib/posta-recovery/staged-v2",
	]);
	assert.deepEqual(unitProperty(unit, "CapabilityBoundingSet"), [""]);
	assert.deepEqual(unitProperty(unit, "AmbientCapabilities"), [""]);
	assert.deepEqual(unitProperty(unit, "NoNewPrivileges"), ["yes"]);
	assert.deepEqual(unitProperty(unit, "ProtectSystem"), ["strict"]);
	assert.deepEqual(unitProperty(unit, "Restart"), ["no"]);
	assert.equal(unitProperty(unit, "ReadWritePaths").length, 0);
	const unset = unitProperty(unit, "UnsetEnvironment").join(" ").split(" ");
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
});
