import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import test from "node:test";

const systemd = "tests/linux/run-recovery-replay-systemd-fixture.sh";
const entrypoint = "tests/linux/run-recovery-replay-entrypoint-fixture.sh";
const helper = "tests/helpers/prepare-recovery-replay-systemd-fixture.mjs";

test("disposable replay-only systemd fixture exercises closed copy replay and a tampered observation", () => {
	const script = readFileSync(systemd, "utf8");
	assert.match(script, /cat \/proc\/1\/comm/);
	assert.match(script, /systemd-creds encrypt --name=posta-recovery-keyring/);
	assert.match(script, /systemd-analyze verify/);
	assert.match(script, /COPY_REPLAYED_CLOSED/);
	assert.match(script, /contact.*unsubscribed/is);
	assert.match(script, /consent.*0/is);
	assert.match(script, /job.*suppressed/is);
	assert.match(script, /source.*pending/is);
	assert.match(script, /copy.*applied/is);
	assert.match(script, /second-workspaces/);
	assert.match(script, /first_summary.*second_summary/is);
	assert.match(script, /"phase":"ACTIVE"/);
	assert.match(script, /tampered CLOSED observation/);
	assert.match(script, /test ! -e "\$negative_workspace\/replay\.claimed"/);
	assert.match(script, /reports_after.*reports_before/is);
	assert.match(script, /PrivateNetwork/);
	assert.match(script, /authorityCurrent.*false/);
	assert.match(script, /admission.*false/);
	assert.match(script, /ack.*false/);
	assert.match(script, /send.*false/);
	const entry = readFileSync(entrypoint, "utf8");
	assert.match(entry, /test -r/);
	assert.match(entry, /test ! -w/);
	assert.match(entry, /exec \/usr\/local\/bin\/node/);
	const preparation = readFileSync(helper, "utf8");
	assert.match(preparation, /disposable-recovery-replay-only/);
	assert.match(preparation, /initializeCandidateReceiptOrder/);
	assert.match(preparation, /kind: "unsubscribe"/);
	assert.match(preparation, /phase: "CLOSED"/);
	assert.match(preparation, /authorityCurrent: false/);
	assert.match(preparation, /keys\.dedup\.fill\(0\)/);
});

test("new replay-only fixture scripts pass syntax checks", () => {
	for (const file of [systemd, entrypoint]) {
		const result = spawnSync("bash", ["-n", file], { encoding: "utf8" });
		assert.equal(result.status, 0, `${file}: ${result.stderr}`);
	}
	const node = spawnSync(process.execPath, ["--check", helper], {
		encoding: "utf8",
	});
	assert.equal(node.status, 0, node.stderr);
});

test("opt-in executes the disposable replay-only unit under real Docker/systemd", {
	skip:
		process.env.POSTA_RUN_RECOVERY_REPLAY_SYSTEMD_FIXTURE !== "1"
			? "set POSTA_RUN_RECOVERY_REPLAY_SYSTEMD_FIXTURE=1"
			: false,
	timeout: 180_000,
}, () => {
	const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const image = `posta-recovery-replay-systemd-fixture:${suffix}`;
	const container = `posta-recovery-replay-fixture-${suffix}`;
	const workspace = realpathSync(process.cwd());
	const invokeDocker = (args, timeout = 120_000) =>
		spawnSync("docker", args, {
			cwd: workspace,
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
			timeout,
		});
	const commandFailure = (args, result) =>
		new Error(
			`docker ${args.join(" ")}\nstatus=${result.status}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
		);
	const diagnostics = () => {
		const state = invokeDocker([
			"container",
			"inspect",
			"--format",
			"{{json .State}}",
			container,
		]);
		const logs = invokeDocker(["logs", container], 10_000);
		return [
			`container-state status=${state.status}`,
			state.stdout,
			state.stderr,
			`container-logs status=${logs.status}`,
			logs.stdout,
			logs.stderr,
		].join("\n");
	};
	const run = (command, args, timeout = 120_000) => {
		assert.equal(command, "docker");
		const result = invokeDocker(args, timeout);
		assert.equal(result.status, 0, commandFailure(args, result).message);
		return result;
	};
	const waitForSystemd = () => {
		const deadline = Date.now() + 15_000;
		let attempts = 0;
		let last;
		while (Date.now() < deadline) {
			attempts += 1;
			last = invokeDocker(
				["exec", container, "systemctl", "is-system-running"],
				5_000,
			);
			const state = last.stdout.trim();
			if (
				last.status === 0 &&
				!last.error &&
				state === "running" &&
				last.stderr === ""
			)
				return;
			const busStarting =
				last.status === 1 &&
				!last.error &&
				last.stdout === "" &&
				last.stderr.trim() ===
					"Failed to connect to bus: No such file or directory";
			const systemStarting =
				last.status === 1 &&
				!last.error &&
				["initializing", "starting"].includes(state) &&
				last.stderr === "";
			if (!busStarting && !systemStarting)
				throw new Error(
					`${
						commandFailure(
							["exec", container, "systemctl", "is-system-running"],
							last,
						).message
					}\nattempts=${attempts}\n${diagnostics()}`,
				);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		}
		throw new Error(
			`systemd boot timed out after 15000ms; attempts=${attempts}\n${
				last
					? commandFailure(
							["exec", container, "systemctl", "is-system-running"],
							last,
						).message
					: "no systemctl result"
			}\n${diagnostics()}`,
		);
	};
	const exactMissing = (result, resource, name, inspect = false) =>
		result.status === 1 &&
		!result.error &&
		(!inspect || result.stdout === "[]\n") &&
		(!result.stdout || inspect) &&
		result.stderr.trim() ===
			`Error response from daemon: No such ${resource}: ${name}`;
	const cleanupErrors = [];
	const recordCleanup = (action) => {
		try {
			action();
		} catch (error) {
			cleanupErrors.push(error);
		}
	};
	let primaryError;
	try {
		run("docker", [
			"build",
			"-f",
			"tests/linux/systemd-node.Dockerfile",
			"-t",
			image,
			".",
		]);
		run("docker", [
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
		waitForSystemd();
		run("docker", [
			"exec",
			container,
			"sh",
			"-c",
			'printf "%s\\n" disposable-recovery-replay-only > /run/posta-recovery-replay-fixture-only',
		]);
		const result = run("docker", [
			"exec",
			container,
			"bash",
			"/app/tests/linux/run-recovery-replay-systemd-fixture.sh",
		]);
		assert.match(result.stdout, /"functionalUnsubscribe":true/);
		assert.match(result.stdout, /"cleanRerun":true/);
		assert.match(result.stdout, /"idempotentFunctionalSummary":true/);
		assert.match(result.stdout, /"tamperedReplayReportCreated":false/);
		assert.match(result.stdout, /"send":false/);
		assert.match(result.stdout, /"productionReady":false/);
	} catch (error) {
		primaryError = error;
	}
	recordCleanup(() => {
		const args = ["rm", "-f", container];
		const result = invokeDocker(args);
		if (result.status !== 0 && !exactMissing(result, "container", container))
			throw commandFailure(args, result);
	});
	recordCleanup(() => {
		const args = ["image", "rm", image];
		const result = invokeDocker(args);
		if (result.status !== 0 && !exactMissing(result, "image", image))
			throw commandFailure(args, result);
	});
	recordCleanup(() => {
		const args = ["container", "inspect", container];
		const result = invokeDocker(args);
		if (!exactMissing(result, "container", container, true))
			throw commandFailure(args, result);
	});
	recordCleanup(() => {
		const args = ["image", "inspect", image];
		const result = invokeDocker(args);
		if (!exactMissing(result, "image", image, true))
			throw commandFailure(args, result);
	});
	if (primaryError && cleanupErrors.length)
		throw new AggregateError(
			[primaryError, ...cleanupErrors],
			"recovery replay fixture and cleanup failed",
			{ cause: primaryError },
		);
	if (primaryError) throw primaryError;
	if (cleanupErrors.length)
		throw new AggregateError(
			cleanupErrors,
			"recovery replay fixture cleanup failed",
		);
});
