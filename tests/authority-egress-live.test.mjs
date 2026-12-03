import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import test from "node:test";

const fixture = "tests/linux/run-authority-egress-live-fixture.sh";

test("isolated live egress fixture covers the complete local lease boundary", () => {
	const source = readFileSync(fixture, "utf8");
	for (const marker of [
		"leaseLocal",
		"rotationWithoutOverlap",
		"establishedFlowDenied",
		"oldAddressDenied",
		"newAddressAllowed",
		"wrongPortDenied",
		"nonAllowlistedDenied",
		"privateDenied",
		"imdsDenied",
		"invalidRefreshDidNotExtend",
		"expiryDenied",
		"guardStopDenied",
		"cleanupComplete",
	])
		assert.match(source, new RegExp(`"${marker}":true`));
	assert.match(source, /"elementTtlSeconds":15/);
	assert.match(source, /"refreshSeconds":5/);
	assert.doesNotMatch(
		source,
		/run-authority-observed-closed-generation-fixture/,
	);
});

test("opt-in proves UID-scoped authority egress with real systemd and nftables", {
	skip:
		process.env.POSTA_RUN_AUTHORITY_EGRESS_LIVE_FIXTURE !== "1"
			? "set POSTA_RUN_AUTHORITY_EGRESS_LIVE_FIXTURE=1"
			: false,
	timeout: 240_000,
}, () => {
	const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const image = `posta-authority-egress-live:${suffix}`;
	const container = `posta-authority-egress-live-${suffix}`;
	const workspace = realpathSync(process.cwd());
	const invoke = (args, timeout = 120_000) =>
		spawnSync("docker", args, {
			cwd: workspace,
			encoding: "utf8",
			maxBuffer: 12 * 1024 * 1024,
			timeout,
		});
	const report = (args, result) =>
		`docker ${args.join(" ")}\nstatus=${result.status}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`;
	const run = (args, timeout) => {
		const result = invoke(args, timeout);
		assert.equal(result.status, 0, report(args, result));
		return result;
	};
	let primaryError;
	const cleanupErrors = [];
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
			"--cgroupns=private",
			"--name",
			container,
			"-v",
			"/sys/fs/cgroup:/sys/fs/cgroup:rw",
			"-v",
			`${workspace}:/app:ro`,
			image,
		]);
		const deadline = Date.now() + 15_000;
		while (true) {
			const status = invoke(
				["exec", container, "systemctl", "is-system-running"],
				5_000,
			);
			const state = status.stdout.trim();
			if (["running", "degraded"].includes(state)) break;
			if (Date.now() >= deadline)
				throw new Error(`systemd boot timeout\n${report([], status)}`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		}
		const result = run(["exec", container, "bash", `/app/${fixture}`], 210_000);
		const evidence = JSON.parse(result.stdout.trim().split("\n").at(-1));
		for (const value of Object.values(evidence)) assert.equal(value, true);
	} catch (error) {
		primaryError = error;
	}
	for (const args of [
		["rm", "-f", container],
		["image", "rm", image],
	]) {
		const result = invoke(args);
		if (result.status !== 0 && !/No such (container|image)/.test(result.stderr))
			cleanupErrors.push(new Error(report(args, result)));
	}
	if (primaryError) throw primaryError;
	if (cleanupErrors.length) throw new AggregateError(cleanupErrors);
});
