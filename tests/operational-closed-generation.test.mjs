import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import test from "node:test";
import * as loader from "../server/intake/operational-closed-generation-loader.mjs";
import * as root from "../server/intake/operational-closed-generation-root.mjs";
import * as peer from "../server/intake/operational-closed-peer.mjs";
import * as receiver from "../server/intake/operational-closed-receiver.mjs";

const directory = "infra/aws/candidates/operational-closed";
const read = (name) => readFileSync(`${directory}/${name}`, "utf8");
const active = (value) =>
	value
		.split(/\r?\n/)
		.filter((line) => line && !line.startsWith("#"))
		.join("\n");
const property = (value, name) =>
	active(value)
		.split("\n")
		.filter((line) => line.startsWith(`${name}=`))
		.map((line) => line.slice(name.length + 1));

test("operational CLOSED public surfaces are zero-argument and fail outside the fixed production identity", async () => {
	assert.deepEqual(Object.keys(loader), ["loadOperationalClosedGeneration"]);
	assert.deepEqual(Object.keys(root), [
		"createOperationalClosedGenerationRoot",
	]);
	assert.deepEqual(Object.keys(peer).sort(), [
		"loadOperationalClosedCoordinatorPeers",
		"runOperationalClosedReceiverPeer",
		"runOperationalClosedWorkerPeer",
	]);
	assert.deepEqual(Object.keys(receiver), ["runOperationalClosedReceiver"]);
	for (const value of [
		...Object.values(loader),
		...Object.values(root),
		...Object.values(peer),
		...Object.values(receiver),
	])
		assert.equal(value.length, 0);
	await assert.rejects(loader.loadOperationalClosedGeneration());
	await assert.rejects(root.createOperationalClosedGenerationRoot());
	assert.throws(peer.loadOperationalClosedCoordinatorPeers);
	await assert.rejects(peer.runOperationalClosedReceiverPeer());
	await assert.rejects(peer.runOperationalClosedWorkerPeer());
	await assert.rejects(receiver.runOperationalClosedReceiver());
});

test("operational CLOSED units are manual, networkless and keep data coordinator-only", () => {
	const services = [
		"posta-coordinator-supervisor.service",
		"posta-coordinator.service",
		"posta-receiver.service",
		"posta-worker.service",
	];
	for (const name of services) {
		const unit = read(name);
		assert.equal(active(unit).includes("[Install]"), false, name);
		assert.deepEqual(property(unit, "Restart"), ["no"], name);
		assert.deepEqual(property(unit, "PrivateNetwork"), ["yes"], name);
		assert.deepEqual(
			property(unit, "RestrictAddressFamilies"),
			["AF_UNIX"],
			name,
		);
		assert.deepEqual(property(unit, "NoNewPrivileges"), ["yes"], name);
		assert.deepEqual(property(unit, "CapabilityBoundingSet"), [""], name);
		assert.deepEqual(
			property(unit, "Environment"),
			["NODE_ENV=production"],
			name,
		);
		assert.equal(
			/EnvironmentFile=|LoadCredential/.test(active(unit)),
			false,
			name,
		);
	}
	const supervisor = read("posta-coordinator-supervisor.service");
	assert.deepEqual(property(supervisor, "Type"), ["notify"]);
	assert.deepEqual(property(supervisor, "NotifyAccess"), ["main"]);
	assert.deepEqual(property(supervisor, "WatchdogSec"), ["10s"]);
	const coordinator = read("posta-coordinator.service");
	assert.deepEqual(property(coordinator, "ReadOnlyPaths"), [
		"/opt/posta/releases/operational-closed-v1 /opt/posta/data /var/lib/posta-coordinator",
	]);
	assert.deepEqual(property(coordinator, "ReadWritePaths"), []);
	assert.deepEqual(property(coordinator, "User"), ["posta-coordinator"]);
	for (const name of ["posta-receiver.service", "posta-worker.service"]) {
		assert.deepEqual(property(read(name), "InaccessiblePaths"), [
			"-/opt/posta/data -/var/lib/posta-coordinator -/etc/posta",
		]);
		assert.deepEqual(property(read(name), "ReadWritePaths"), []);
	}
	const socket = read("posta-operational-closed.socket");
	assert.deepEqual(property(socket, "ListenStream"), [
		"/run/posta-operational-closed.sock",
	]);
	assert.equal(/http|public-intake/i.test(active(socket)), false);
	const publicSocket = read("posta-receiver.socket");
	assert.deepEqual(property(publicSocket, "ListenStream"), [
		"/run/posta-public-intake/http.sock",
	]);
	assert.deepEqual(property(publicSocket, "FileDescriptorName"), [
		"public-intake",
	]);
	for (const name of [
		"posta-operational-closed.target",
		"system-posta.slice",
		"posta-operational-closed.socket",
		"posta-receiver.socket",
	])
		assert.equal(active(read(name)).includes("[Install]"), false, name);
});

test("closed generation contains no domain, provider or experimental composition surface", () => {
	const files = [
		"server/intake/operational-closed-generation-loader-engine.mjs",
		"server/intake/operational-closed-generation-loader.mjs",
		"server/intake/operational-closed-peer-engine.mjs",
		"server/intake/operational-closed-peer.mjs",
		"server/intake/operational-closed-generation-root.mjs",
		"server/intake/operational-closed-receiver.mjs",
		"scripts/posta-coordinator-operational-closed.mjs",
		"scripts/posta-receiver-operational-closed.mjs",
		"scripts/posta-worker-operational-closed.mjs",
	];
	const source = files.map((file) => readFileSync(file, "utf8")).join("\n");
	assert.equal(/experimental-/i.test(source), false);
	assert.equal(
		/@aws-sdk|provider\.mjs|sendEmail|DeleteMessage|ReceiveMessage/.test(
			source,
		),
		false,
	);
	assert.match(source, /statusCode = 503/);
	assert.match(source, /"Cache-Control", "no-store"/);
	assert.match(source, /"Referrer-Policy", "no-referrer"/);
	assert.match(source, /reconciliationRequired: true/);
	for (const gate of [
		"authorityCurrent",
		"recoveryValidated",
		"admission",
		"ack",
		"deletePermitted",
		"send",
		"productionReady",
	])
		assert.match(source, new RegExp(`${gate}: false`), gate);
	const protocol = readFileSync(
		"server/intake/operational-closed-peer-engine.mjs",
		"utf8",
	);
	assert.match(protocol, /\["health", "close"\]/);
	assert.equal(
		/unsubscribe|sns|dispatch|payload|tenant|jobId/i.test(protocol),
		false,
	);
});

test("systemd fixture covers production-mode 503, read-only data and supervisor containment", () => {
	const shell = readFileSync(
		"tests/linux/run-operational-closed-generation-fixture.sh",
		"utf8",
	);
	for (const marker of [
		"publicHttpStatus",
		"coordinatorOpenedMainReadOnly",
		"coordinatorOpenedSpoolReadOnly",
		"sqliteSidecarsAbsent",
		"supervisorSigstopContained",
		"supervisorSigkillContained",
		"weakenedSpoolRejected",
		"peerSigstopContained",
		"peerSigkillContained",
		"artifactDriftContained",
		"databaseReplacementContained",
		"preexistingSidecarRejected",
	])
		assert.match(shell, new RegExp(marker));
	assert.match(shell, /HTTP\/1\.1 503 Service Unavailable/);
	assert.match(shell, /contain_signal "\$role" STOP/);
	assert.match(shell, /contain_signal "\$role" KILL/);
});

test("fixed release and watchdog pin runtime, units, database identity and exact peers", () => {
	const files = [
		"scripts/prepare-operational-closed-integrity.py",
		"scripts/posta-operational-closed-supervisor.py",
		"scripts/posta-operational-closed-peer.py",
		...[
			"posta-coordinator-supervisor.service",
			"posta-coordinator.service",
			"posta-receiver.service",
			"posta-worker.service",
		].map((name) => `${directory}/${name}`),
	];
	const source = files.map((file) => readFileSync(file, "utf8")).join("\n");
	assert.equal(source.includes("/opt/posta/current"), false);
	assert.match(source, /\/opt\/posta\/releases\/operational-closed-v1/);
	for (const marker of [
		"operational-closed-integrity.json",
		"O_NOFOLLOW",
		"InvocationID",
		"DropInPaths",
		"ControlPID",
		"TasksCurrent",
		"pidfd_open",
		"cgroup.procs",
		"fdinfo",
		"st_ino",
	])
		assert.match(source, new RegExp(marker));
});

test("opt-in executes and cleans the final CLOSED composition under Docker/systemd", {
	skip:
		process.env.POSTA_RUN_OPERATIONAL_CLOSED_SYSTEMD_FIXTURE !== "1"
			? "set POSTA_RUN_OPERATIONAL_CLOSED_SYSTEMD_FIXTURE=1"
			: false,
	timeout: 240_000,
}, () => {
	const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const image = `posta-operational-closed-systemd:${suffix}`;
	const container = `posta-operational-closed-${suffix}`;
	const workspace = realpathSync(process.cwd());
	const invoke = (args, timeout = 120_000) =>
		spawnSync("docker", args, {
			cwd: workspace,
			encoding: "utf8",
			maxBuffer: 8 * 1024 * 1024,
			timeout,
		});
	const failure = (args, result) =>
		new Error(
			`docker ${args.join(" ")}\nstatus=${result.status}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
		);
	const run = (args, timeout) => {
		const result = invoke(args, timeout);
		assert.equal(result.status, 0, failure(args, result).message);
		return result;
	};
	const diagnostics = () => {
		const state = invoke(
			["container", "inspect", "--format", "{{json .State}}", container],
			10_000,
		);
		const logs = invoke(["logs", container], 10_000);
		return `${state.stdout}\n${state.stderr}\n${logs.stdout}\n${logs.stderr}`;
	};
	const waitForSystemd = () => {
		const deadline = Date.now() + 15_000;
		let last;
		while (Date.now() < deadline) {
			last = invoke(
				["exec", container, "systemctl", "is-system-running"],
				5_000,
			);
			const state = last.stdout.trim();
			if (
				!last.error &&
				last.stderr === "" &&
				((last.status === 0 && state === "running") ||
					(last.status === 1 && state === "degraded"))
			)
				return;
			const transientBus =
				last.status === 1 &&
				last.stdout === "" &&
				last.stderr.trim() ===
					"Failed to connect to bus: No such file or directory";
			const transientBoot =
				last.status === 1 &&
				["initializing", "starting"].includes(state) &&
				last.stderr === "";
			if (!transientBus && !transientBoot)
				throw new Error(
					`${failure(["exec", container, "systemctl", "is-system-running"], last).message}\n${diagnostics()}`,
				);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		}
		throw new Error(
			`systemd boot timeout\n${last?.stdout ?? ""}\n${diagnostics()}`,
		);
	};
	const exactMissing = (result, resource, name, inspect = false) =>
		result.status === 1 &&
		!result.error &&
		(!inspect || result.stdout === "[]\n") &&
		result.stderr.trim() ===
			`Error response from daemon: No such ${resource}: ${name}`;
	const cleanupErrors = [];
	const cleanup = (action) => {
		try {
			action();
		} catch (error) {
			cleanupErrors.push(error);
		}
	};
	let primaryError;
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
		waitForSystemd();
		run([
			"exec",
			container,
			"sh",
			"-c",
			'printf "%s\\n" disposable-operational-closed > /run/posta-operational-closed-fixture-only',
		]);
		const result = run(
			[
				"exec",
				container,
				"bash",
				"/app/tests/linux/run-operational-closed-generation-fixture.sh",
			],
			180_000,
		);
		for (const marker of [
			'"publicHttpStatus":503',
			'"preexistingSidecarRejected":true',
			'"databaseReplacementContained":true',
			'"artifactDriftContained":true',
			'"peerSigstopContained":true',
			'"peerSigkillContained":true',
			'"send":false',
			'"productionReady":false',
		])
			assert.match(result.stdout, new RegExp(marker));
	} catch (error) {
		primaryError = error;
	}
	cleanup(() => {
		const args = ["rm", "-f", container];
		const result = invoke(args);
		if (result.status !== 0 && !exactMissing(result, "container", container))
			throw failure(args, result);
	});
	cleanup(() => {
		const args = ["image", "rm", image];
		const result = invoke(args);
		if (result.status !== 0 && !exactMissing(result, "image", image))
			throw failure(args, result);
	});
	cleanup(() => {
		const args = ["container", "inspect", container];
		const result = invoke(args);
		if (!exactMissing(result, "container", container, true))
			throw failure(args, result);
	});
	cleanup(() => {
		const args = ["image", "inspect", image];
		const result = invoke(args);
		if (!exactMissing(result, "image", image, true))
			throw failure(args, result);
	});
	if (primaryError && cleanupErrors.length)
		throw new AggregateError(
			[primaryError, ...cleanupErrors],
			"CLOSED fixture and cleanup failed",
			{ cause: primaryError },
		);
	if (primaryError) throw primaryError;
	if (cleanupErrors.length)
		throw new AggregateError(cleanupErrors, "CLOSED fixture cleanup failed");
});
