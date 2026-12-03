import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import test from "node:test";

const systemd = "tests/linux/run-recovery-staging-v2-systemd-chain-fixture.sh";
const helper =
	"tests/helpers/run-recovery-staging-v2-systemd-chain-fixture.mjs";

test("disposable staging V2 systemd fixture preserves the closed ordered chain", () => {
	const script = readFileSync(systemd, "utf8");
	assert.match(script, /cat \/proc\/1\/comm/);
	assert.match(script, /systemd-creds encrypt/);
	assert.match(script, /systemd-analyze verify/);
	assert.match(script, /systemctl start "\$validator"/);
	assert.match(script, /validator chain accepted a missing materialization/);
	assert.match(script, /ExecMainStartTimestampMonotonic/);
	assert.match(script, /materializer_started.*publisher_started/is);
	assert.match(script, /publisher_started.*validator_started/is);
	assert.match(script, /syntheticCredentials.*true/);
	assert.match(script, /send.*false/);
	assert.match(script, /productionReady.*false/);
	assert.match(script, /cleaned.*true/);

	const source = readFileSync(helper, "utf8");
	assert.match(source, /disposable-recovery-staging-v2-chain-only/);
	assert.match(source, /readlinkSync\("\/proc\/self\/ns\/net"\)/);
	assert.match(source, /readlinkSync\("\/proc\/1\/ns\/net"\)/);
	assert.match(source, /providerEnvironmentAbsent: true/);
	assert.match(source, /authorityCurrent: false/);
	assert.match(source, /recoveryValidated: false/);
	assert.match(source, /admission: false/);
	assert.match(source, /ack: false/);
	assert.match(source, /deletePermitted: false/);
	assert.match(source, /send: false/);
	assert.doesNotMatch(
		source,
		/fetch\(|https?:\/\/|DynamoDB|SESClient|SQSClient/,
	);
});

test("staging V2 chain fixture scripts pass syntax checks and reject local execution", () => {
	const bash = spawnSync("bash", ["-n", systemd], { encoding: "utf8" });
	assert.equal(bash.status, 0, bash.stderr);
	const node = spawnSync(process.execPath, ["--check", helper], {
		encoding: "utf8",
	});
	assert.equal(node.status, 0, node.stderr);
	const local = spawnSync(process.execPath, [helper], {
		encoding: "utf8",
		env: {
			...process.env,
			NODE_ENV: "test",
			POSTA_TEST_SLICE: "1",
			POSTA_RECOVERY_STAGING_V2_CHAIN_FIXTURE: "1",
			POSTA_RECOVERY_STAGING_V2_CHAIN_STAGE: "materializer",
		},
	});
	assert.notEqual(local.status, 0);
});

test("opt-in executes the disposable staging chain under real Docker/systemd", {
	skip:
		process.env.POSTA_RUN_RECOVERY_STAGING_V2_SYSTEMD_FIXTURE !== "1"
			? "set POSTA_RUN_RECOVERY_STAGING_V2_SYSTEMD_FIXTURE=1"
			: false,
	timeout: 180_000,
}, () => {
	const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const image = `posta-recovery-staging-chain-fixture:${suffix}`;
	const container = `posta-recovery-staging-chain-${suffix}`;
	const workspace = realpathSync(process.cwd());
	const docker = (args, timeout = 120_000) =>
		spawnSync("docker", args, {
			cwd: workspace,
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
			timeout,
		});
	const commandFailure = (args, result) =>
		`docker ${args.join(" ")}\nstatus=${result.status}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`;
	const run = (args, timeout) => {
		const result = docker(args, timeout);
		assert.equal(result.status, 0, commandFailure(args, result));
		return result;
	};
	const missing = (result, resource, name, inspect = false) =>
		result.status === 1 &&
		!result.error &&
		(!inspect || result.stdout === "[]\n") &&
		(!result.stdout || inspect) &&
		result.stderr.trim() ===
			`Error response from daemon: No such ${resource}: ${name}`;
	let primary;
	const cleanup = [];
	try {
		run([
			"build",
			"-f",
			"tests/linux/systemd-node.Dockerfile",
			"-t",
			image,
			".",
		]);
		run([
			"run",
			"-d",
			"--privileged",
			"--cgroupns=host",
			"--name",
			container,
			"-v",
			"/sys/fs/cgroup:/sys/fs/cgroup:rw",
			"-v",
			`${workspace}:/app:ro`,
			image,
		]);
		const deadline = Date.now() + 15_000;
		let ready = false;
		while (Date.now() < deadline) {
			const state = docker(
				["exec", container, "systemctl", "is-system-running"],
				5_000,
			);
			if (state.status === 0 && state.stdout.trim() === "running") {
				ready = true;
				break;
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		}
		assert.equal(ready, true, "systemd did not reach running state");
		run([
			"exec",
			container,
			"sh",
			"-c",
			'printf "%s\\n" disposable-recovery-staging-v2-chain-only > /run/posta-recovery-staging-v2-chain-fixture-only',
		]);
		const result = run([
			"exec",
			container,
			"bash",
			"/app/tests/linux/run-recovery-staging-v2-systemd-chain-fixture.sh",
		]);
		assert.match(result.stdout, /"missingMaterializationRejected":true/);
		assert.match(result.stdout, /"ordered":true/);
		assert.match(result.stdout, /"network":false/);
		assert.match(result.stdout, /"send":false/);
		assert.match(result.stdout, /"cleaned":true/);
	} catch (error) {
		primary = error;
	}
	for (const [args, resource, name, inspect] of [
		[["rm", "-f", container], "container", container, false],
		[["image", "rm", "-f", image], "image", image, true],
	]) {
		const result = docker(args);
		if (result.status !== 0 && !missing(result, resource, name, inspect))
			cleanup.push(new Error(commandFailure(args, result)));
	}
	if (primary) throw primary;
	if (cleanup.length)
		throw new AggregateError(cleanup, "fixture cleanup failed");
});
