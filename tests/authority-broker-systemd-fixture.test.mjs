import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const shell = "tests/linux/run-authority-broker-systemd-fixture.sh";
const nodeProbe = "tests/linux/authority-broker-node22-probe.mjs";
const peerProbe = "tests/linux/authority-broker-socket-activation-probe.py";

test("broker systemd fixture authenticates inherited sockets per frame without weakening CLOSED", () => {
	const source = readFileSync(shell, "utf8");
	assert.match(source, /cat \/proc\/1\/comm/);
	assert.match(source, /systemd-analyze verify/);
	assert.match(source, /\/proc\/\$service_pid\/fd\/3/);
	assert.match(source, /\/run\/credentials\/\$service\/\$name/);
	assert.match(source, /listenerSoPeercredObserved/);
	assert.match(source, /brokerListenerPeerUid":0/);
	assert.match(source, /writerListenerPeerUid":0/);
	assert.match(source, /listenerPeerMatchesServiceUid":false/);
	assert.match(source, /writerCredentialPathCompatible":true/);
	assert.match(source, /releaseRuntimeEligible/);
	assert.match(source, /frameCredentialsAuthenticated":true/);
	assert.match(source, /reserveConfirmed":true/);
	assert.match(source, /confirmConfirmed":true/);
	assert.match(source, /timeoutRestartObserveValidated":true/);
	assert.match(source, /observedRemoteState":"ABSENT"/);
	assert.match(source, /uncertainLedgerPreserved":true/);
	assert.match(source, /authorityCurrent":false/);
	assert.match(source, /authorityHeadVerified":false/);
	assert.match(source, /admission":false/);
	assert.match(source, /ack":false/);
	assert.match(source, /send":false/);
	assert.match(source, /productionReady":false/);
	assert.match(source, /processesClosed":true/);
	assert.match(source, /cleanupProven":true/);
	assert.doesNotMatch(source, /--network[ =](?:bridge|host)|-p [0-9]|docker\.sock/);

	const helper = readFileSync(nodeProbe, "utf8");
	assert.match(helper, /process\.version, \/\^v22/);
	assert.match(helper, /releaseRuntimeEligible/);
	assert.match(helper, /createOperationalAuthorityBrokerClient/);
	assert.match(helper, /remoteState, "RESERVED"/);
	assert.match(helper, /remoteState, "CONFIRMED"/);
	assert.match(helper, /remoteState, "ABSENT"/);
	assert.match(helper, /transportUnknown: true/);
	assert.match(helper, /uncertainLatched: true/);
	assert.match(helper, /explicitObserve: true/);
	assert.doesNotMatch(helper, /authorityCurrent:\s*true|admission:\s*true|ack:\s*true|send:\s*true|productionReady:\s*true/);

	const peer = readFileSync(peerProbe, "utf8");
	assert.match(peer, /socket\.SO_PEERCRED/);
	assert.match(peer, /connection\.connect\(path\)/);
	assert.doesNotMatch(peer, /sendall|send\(/);
});

test("broker systemd fixture sources pass local syntax checks", () => {
	const bash = spawnSync("bash", ["-n", shell], { encoding: "utf8" });
	assert.equal(bash.status, 0, bash.stderr);
	const node = spawnSync(process.execPath, ["--check", nodeProbe], { encoding: "utf8" });
	assert.equal(node.status, 0, node.stderr);
	const python = spawnSync("python3", ["-m", "py_compile", peerProbe], { encoding: "utf8" });
	assert.equal(python.status, 0, python.stderr);
});

test("opt-in proves the broker generation under isolated Docker/systemd Node 22", {
	skip:
		process.env.POSTA_RUN_AUTHORITY_BROKER_SYSTEMD_FIXTURE !== "1"
			? "set POSTA_RUN_AUTHORITY_BROKER_SYSTEMD_FIXTURE=1"
			: false,
	timeout: 240_000,
}, () => {
	const node22Image = process.env.POSTA_NODE22_IMAGE;
	assert.ok(node22Image, "set POSTA_NODE22_IMAGE to an already-local Node 22 image or image ID");
	const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const imageTag = `posta-authority-broker-systemd:${suffix}`;
	const workspace = realpathSync(process.cwd());
	const staging = mkdtempSync(join(tmpdir(), "posta-authority-broker-systemd-"));
	const invoke = (args, timeout = 120_000) => spawnSync("docker", args, {
		cwd: workspace,
		encoding: "utf8",
		maxBuffer: 12 * 1024 * 1024,
		timeout,
	});
	const failure = (args, result) => new Error(
		`docker ${args.join(" ")}\nstatus=${result.status}\n${result.error ?? ""}\n${result.stdout}\n${result.stderr}`,
	);
	const run = (args, timeout) => {
		const result = invoke(args, timeout);
		assert.equal(result.status, 0, failure(args, result).message);
		return result;
	};
	const exactMissing = (result, resource, identity, inspect = false) =>
		result.status === 1 && !result.error && (!inspect || result.stdout === "[]\n") &&
		result.stderr.trim() === `Error response from daemon: No such ${resource}: ${identity}`;
	let imageId;
	let containerId;
	let nodeSourceContainerId;
	let fixtureEvidence;
	const cleanupErrors = [];
	const cleanup = (action) => {
		try { action(); } catch (error) { cleanupErrors.push(error); }
	};
	const diagnostics = () => {
		if (!containerId) return "container not created";
		const state = invoke(["container", "inspect", "--format", "{{json .State}}", containerId], 10_000);
		const logs = invoke(["logs", containerId], 10_000);
		return `${state.stdout}\n${state.stderr}\n${logs.stdout}\n${logs.stderr}`;
	};
	const waitForSystemd = () => {
		const deadline = Date.now() + 15_000;
		let last;
		while (Date.now() < deadline) {
			last = invoke(["exec", containerId, "systemctl", "is-system-running"], 5_000);
			const state = last.stdout.trim();
			if (!last.error && last.stderr === "" && ((last.status === 0 && state === "running") || (last.status === 1 && state === "degraded"))) return;
			const transientBus = last.status === 1 && last.stdout === "" && last.stderr.trim() === "Failed to connect to bus: No such file or directory";
			const transientBoot = last.status === 1 && ["initializing", "starting"].includes(state) && last.stderr === "";
			if (!transientBus && !transientBoot) throw new Error(`${failure(["exec", containerId, "systemctl", "is-system-running"], last).message}\n${diagnostics()}`);
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
		}
		throw new Error(`systemd boot timeout\n${last?.stdout ?? ""}\n${diagnostics()}`);
	};
	const files = [
		"scripts/posta_intake_authority_broker.py",
		"scripts/posta-intake-authority-broker-service.py",
		"scripts/posta_intake_authority_unix.py",
		"scripts/posta-intake-authority-broker-writer-service.py",
		"scripts/posta-authority-broker-peer.py",
		"server/intake/operational-authority-broker-client.mjs",
		"server/intake/strict-json.mjs",
		"infra/aws/candidates/paired/posta-intake-authority-broker.service",
		"infra/aws/candidates/paired/posta-intake-authority-broker.socket",
		"infra/aws/candidates/paired/posta-intake-authority-broker-writer.service",
		"infra/aws/candidates/paired/posta-intake-authority-broker-writer.socket",
		peerProbe,
		nodeProbe,
		shell,
	];
	let primaryError;
	try {
		const localNode = run(["image", "inspect", "--format", "{{.Id}}", node22Image]);
		assert.match(localNode.stdout.trim(), /^sha256:[a-f0-9]{64}$/);
		const version = run(["run", "--rm", "--network", "none", node22Image, "node", "--version"]).stdout.trim();
		assert.match(version, /^v22\./);
		// The image build may fetch only the public Debian packages fixed by the
		// repository Dockerfile.  The actual disposable runtime below has no
		// network namespace and exposes no ports.
		run(["build", "-f", "tests/linux/systemd-node.Dockerfile", "-t", imageTag, "."], 180_000);
		imageId = run(["image", "inspect", "--format", "{{.Id}}", imageTag]).stdout.trim();
		containerId = run([
			"run", "-d", "--privileged", "--network", "none", "--cgroupns=private",
			"-v", "/sys/fs/cgroup:/sys/fs/cgroup:rw", imageTag,
		]).stdout.trim();
		waitForSystemd();
		nodeSourceContainerId = run(["create", "--network", "none", node22Image]).stdout.trim();
		const nodeBinary = join(staging, "node");
		run(["cp", `${nodeSourceContainerId}:/usr/local/bin/node`, nodeBinary]);
		run(["rm", "-f", nodeSourceContainerId]);
		nodeSourceContainerId = undefined;
		run(["exec", containerId, "install", "-d", "-o", "root", "-g", "root", "-m", "0755", "/opt/posta/node22/bin"]);
		run(["cp", nodeBinary, `${containerId}:/opt/posta/node22/bin/node`]);
		run(["exec", containerId, "chmod", "0555", "/opt/posta/node22/bin/node"]);
		for (const file of files) {
			const directory = file.slice(0, file.lastIndexOf("/"));
			run(["exec", containerId, "mkdir", "-p", `/app/${directory}`]);
			run(["cp", file, `${containerId}:/app/${file}`]);
		}
		run(["exec", containerId, "sh", "-c", 'printf "%s\\n" disposable-authority-broker-systemd > /run/posta-authority-broker-fixture-only']);
		const result = run([
			"exec", "-e", `POSTA_NODE22_VERSION=${version}`, containerId,
			"bash", "/app/tests/linux/run-authority-broker-systemd-fixture.sh",
		], 120_000);
		fixtureEvidence = JSON.parse(result.stdout.trim());
		for (const marker of [
			'"node22":true',
			`"nodeVersion":"${version}"`,
			'"releaseRuntimeEligible":true',
			'"brokerFd3SocketActivation":true',
			'"writerFd3SocketActivation":true',
			'"writerCredentialPathCompatible":true',
			'"listenerSoPeercredObserved":true',
			'"brokerListenerPeerUid":0',
			'"writerListenerPeerUid":0',
			'"listenerPeerMatchesServiceUid":false',
			'"frameCredentialsAuthenticated":true',
			'"reserveConfirmed":true',
			'"confirmConfirmed":true',
			'"observedRemoteState":"ABSENT"',
			'"uncertainLedgerPreserved":true',
			'"timeoutRestartObserveValidated":true',
			'"authorityCurrent":false',
			'"admission":false',
			'"ack":false',
			'"send":false',
			'"productionReady":false',
			'"processesClosed":true',
			'"cleanupProven":true',
		]) assert.match(result.stdout, new RegExp(marker));
	} catch (error) {
		primaryError = new AggregateError([error], `authority broker fixture failed\n${diagnostics()}`, { cause: error });
	}
	cleanup(() => {
		if (!nodeSourceContainerId) return;
		const result = invoke(["rm", "-f", nodeSourceContainerId]);
		if (result.status !== 0 && !exactMissing(result, "container", nodeSourceContainerId)) throw failure(["rm", "-f", nodeSourceContainerId], result);
	});
	cleanup(() => {
		if (!containerId) return;
		const result = invoke(["rm", "-f", containerId]);
		if (result.status !== 0 && !exactMissing(result, "container", containerId)) throw failure(["rm", "-f", containerId], result);
	});
	cleanup(() => {
		if (!imageId) return;
		const result = invoke(["image", "rm", "-f", imageId]);
		if (result.status !== 0 && !exactMissing(result, "image", imageId)) throw failure(["image", "rm", "-f", imageId], result);
	});
	cleanup(() => {
		if (!containerId) return;
		const result = invoke(["container", "inspect", containerId]);
		if (!exactMissing(result, "container", containerId, true)) throw failure(["container", "inspect", containerId], result);
	});
	cleanup(() => {
		if (!imageId) return;
		const result = invoke(["image", "inspect", imageId]);
		if (!exactMissing(result, "image", imageId, true)) throw failure(["image", "inspect", imageId], result);
	});
	rmSync(staging, { recursive: true, force: true });
	if (primaryError && cleanupErrors.length) throw new AggregateError([primaryError, ...cleanupErrors], "fixture and cleanup failed", { cause: primaryError });
	if (primaryError) throw primaryError;
	if (cleanupErrors.length) throw new AggregateError(cleanupErrors, "fixture cleanup failed");
	if (process.env.POSTA_AUTHORITY_BROKER_FIXTURE_EVIDENCE === "1") {
		console.log(JSON.stringify({
			fixture: fixtureEvidence,
			cleanup: { containerId, imageId, containerRemoved: true, imageRemoved: true },
		}));
	}
});
