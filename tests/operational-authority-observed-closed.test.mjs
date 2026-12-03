import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { Agent, createServer, request as httpsRequest } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { connect as tlsConnect } from "node:tls";
import * as peer from "../server/intake/operational-authority-observed-peer.mjs";
import * as receiver from "../server/intake/operational-authority-observed-receiver.mjs";
import * as root from "../server/intake/operational-authority-observed-root.mjs";
import * as observer from "../server/intake/operational-authority-observer.mjs";

const directory = "infra/aws/candidates/authority-observed-closed";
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

test("authority-observed CLOSED public APIs are zero-argument and fail outside production identity", async () => {
	assert.deepEqual(Object.keys(observer), [
		"observeOperationalAuthorityClosed",
	]);
	assert.deepEqual(Object.keys(root), [
		"createOperationalAuthorityObservedRoot",
	]);
	assert.deepEqual(Object.keys(receiver), [
		"runOperationalAuthorityObservedPublicReceiver",
	]);
	assert.deepEqual(Object.keys(peer).sort(), [
		"loadOperationalAuthorityObservedPeers",
		"runOperationalAuthorityObservedObserver",
		"runOperationalAuthorityObservedReceiver",
		"runOperationalAuthorityObservedWorker",
	]);
	for (const value of [
		...Object.values(observer),
		...Object.values(root),
		...Object.values(receiver),
		...Object.values(peer),
	])
		assert.equal(value.length, 0);
	await assert.rejects(observer.observeOperationalAuthorityClosed());
	await assert.rejects(root.createOperationalAuthorityObservedRoot());
	assert.throws(peer.loadOperationalAuthorityObservedPeers);
	await assert.rejects(peer.runOperationalAuthorityObservedObserver());
	await assert.rejects(peer.runOperationalAuthorityObservedReceiver());
	await assert.rejects(peer.runOperationalAuthorityObservedWorker());
	await assert.rejects(
		receiver.runOperationalAuthorityObservedPublicReceiver(),
	);
});

test("observer is Unix-only and credentials never reach network or data roles", () => {
	const services = [
		"posta-authority-observed-supervisor.service",
		"posta-coordinator.service",
		"posta-receiver.service",
		"posta-worker.service",
		"posta-authority-observer-credentials.service",
		"posta-authority-observer.service",
	];
	for (const name of services) {
		const unit = read(name);
		assert.equal(active(unit).includes("[Install]"), false, name);
		assert.deepEqual(property(unit, "Restart"), ["no"], name);
		assert.deepEqual(property(unit, "NoNewPrivileges"), ["yes"], name);
		assert.deepEqual(property(unit, "CapabilityBoundingSet"), [""], name);
		assert.deepEqual(
			property(unit, "Environment"),
			["NODE_ENV=production"],
			name,
		);
		assert.match(
			property(unit, "UnsetEnvironment").join(" "),
			/AWS_ACCESS_KEY_ID/,
		);
		assert.match(property(unit, "UnsetEnvironment").join(" "), /SQS_QUEUE_URL/);
	}
	for (const name of services) {
		assert.deepEqual(property(read(name), "PrivateNetwork"), ["yes"], name);
		assert.deepEqual(
			property(read(name), "RestrictAddressFamilies"),
			["AF_UNIX"],
			name,
		);
		if (name !== "posta-authority-observer-credentials.service")
			assert.equal(/LoadCredential/.test(active(read(name))), false, name);
	}
	const staging = read("posta-authority-observer-credentials.service");
	assert.equal(property(staging, "LoadCredential").length, 3);
	assert.equal(property(staging, "LoadCredentialEncrypted").length, 1);
	assert.match(property(staging, "ExecStopPost").join(" "), /--cleanup/);
	const supervisorUnit = read("posta-authority-observed-supervisor.service");
	assert.deepEqual(property(supervisorUnit, "RuntimeDirectory"), [
		"posta-authority-observer-credentials",
	]);
	assert.deepEqual(property(supervisorUnit, "RuntimeDirectoryPreserve"), ["yes"]);
	assert.match(
		property(supervisorUnit, "ReadOnlyPaths").join(" "),
		/\/run\/posta-authority-observer-credentials/,
	);
	const observed = read("posta-authority-observer.service");
	assert.deepEqual(property(observed, "PrivateNetwork"), ["yes"]);
	assert.deepEqual(property(observed, "RestrictAddressFamilies"), ["AF_UNIX"]);
	assert.equal(property(observed, "LoadCredential").length, 0);
	assert.equal(property(observed, "LoadCredentialEncrypted").length, 0);
	assert.deepEqual(property(observed, "SupplementaryGroups"), [
		"posta-observer-credentials",
	]);
	assert.deepEqual(property(observed, "BindReadOnlyPaths"), [
		"/run/posta-authority-observer-credentials/authority-observed-closed-v1:/run/posta-authority-observer-credential-view",
	]);
	assert.deepEqual(property(observed, "InaccessiblePaths"), [
		"-/opt/posta/data -/var/lib/posta-coordinator -/etc/posta/authority-egress.json -/run/posta-authority-egress/allowlist.json",
	]);
	assert.deepEqual(
		property(read("posta-coordinator.service"), "ReadOnlyPaths"),
		[
			"/opt/posta/releases/authority-observed-closed-v1 /opt/posta/data /var/lib/posta-coordinator",
		],
	);
	assert.deepEqual(
		property(read("posta-coordinator.service"), "ReadWritePaths"),
		[],
	);
});

test("observer HTTPS transport creates one dedicated Unix TLS agent per observation", async (t) => {
	const source = readFileSync(
		"server/intake/operational-authority-observer.mjs",
		"utf8",
	);
	assert.doesNotMatch(source, /agent:\s*false/);
	assert.match(source, /new Agent\(\{/);
	assert.match(source, /agent\.createConnection\s*=\s*\(\)\s*=>/);
	assert.match(source, /agent\.destroy\(\)/);
	assert.match(source, /path:\s*egressSocket/);
	assert.match(source, /directoryBefore\.mode & 0o777\) !== 0o550/);
	assert.match(source, /accessSync\(credentialDirectory, fsConstants\.W_OK\)/);
	assert.match(source, /O_RDONLY\s*\|\s*fsConstants\.O_NOFOLLOW/);

	const directory = mkdtempSync(join(tmpdir(), "posta-unix-tls-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const keyPath = join(directory, "server.key");
	const certificatePath = join(directory, "server.crt");
	const socketPath = join(directory, "authority.sock");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			keyPath,
			"-out",
			certificatePath,
			"-days",
			"1",
			"-subj",
			"/CN=authority.invalid",
			"-addext",
			"subjectAltName=DNS:authority.invalid",
		],
		{ stdio: "ignore" },
	);
	const certificate = readFileSync(certificatePath);
	const server = createServer(
		{ key: readFileSync(keyPath), cert: certificate },
		(_request, response) => {
			response.writeHead(200, { "content-type": "text/plain" });
			response.end("closed\n");
		},
	);
	server.listen(socketPath);
	await once(server, "listening");
	t.after(() => new Promise((resolve) => server.close(resolve)));
	let unixConnections = 0;
	const observe = () =>
		new Promise((resolve, reject) => {
			const agent = new Agent({
				keepAlive: false,
				maxSockets: 1,
				maxFreeSockets: 0,
			});
			agent.createConnection = () => {
				unixConnections += 1;
				return tlsConnect({
					path: socketPath,
					servername: "authority.invalid",
					ca: certificate,
				});
			};
			const request = httpsRequest(
				{
					hostname: "authority.invalid",
					port: 443,
					path: "/",
					method: "GET",
					agent,
				},
				(response) => {
					const chunks = [];
					response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
					response.on("end", () => {
						agent.destroy();
						resolve(Buffer.concat(chunks).toString());
					});
				},
			);
			request.once("error", (error) => {
				agent.destroy();
				reject(error);
			});
			request.end();
		});
	assert.deepEqual(await Promise.all([observe(), observe()]), [
		"closed\n",
		"closed\n",
	]);
	assert.equal(unixConnections, 2);
});

test("separate observer protocol is health-close-only and every operational gate remains false", () => {
	const files = [
		"server/intake/operational-authority-observer.mjs",
		"server/intake/operational-authority-observed-peer.mjs",
		"server/intake/operational-authority-observed-root.mjs",
		"server/intake/operational-authority-observed-receiver.mjs",
		"scripts/posta-authority-observed-peer.py",
		"scripts/posta-authority-observed-supervisor.py",
		"scripts/posta-coordinator-authority-observed-closed.mjs",
		"scripts/posta-receiver-authority-observed-closed.mjs",
		"scripts/posta-worker-authority-observed-closed.mjs",
		"scripts/posta-observer-authority-observed-closed.mjs",
	];
	const source = files.map((file) => readFileSync(file, "utf8")).join("\n");
	assert.match(source, /operations = Object\.freeze\(\["health", "close"\]\)/);
	assert.doesNotMatch(
		source,
		/@aws-sdk|SendEmail|ReceiveMessage|DeleteMessage|TransactWrite|PutItem|UpdateItem/,
	);
	for (const gate of [
		"production",
		"clean",
		"admission",
		"ack",
		"deletePermitted",
		"send",
		"productionReady",
	])
		assert.match(source, new RegExp(`${gate}: false`), gate);
	assert.match(source, /reconciliationRequired: true/);
	assert.match(source, /statusCode = 503/);
	assert.match(source, /posta\/authority-observed-closed\/v1/);
	assert.match(source, /\/run\/posta-authority-observed-closed\.sock/);
	for (const digest of [
		"mainWitnessDigest",
		"dlqWitnessDigest",
		"mainRootDigest",
		"dlqRootDigest",
		"mainBindingDigest",
		"dlqBindingDigest",
		"tableDigest",
		"dynamoObservationDigest",
	])
		assert.match(source, new RegExp(digest), digest);
});

test("systemd fixture covers mTLS, Unix egress and full generation fencing", () => {
	const shell = readFileSync(
		"tests/linux/run-authority-observed-closed-generation-fixture.sh",
		"utf8",
	);
	const authority = readFileSync(
		"tests/helpers/authority-observed-mtls-server.mjs",
		"utf8",
	);
	for (const marker of [
		"mutualTlsObserved",
		"challengeBound",
		"observerDataDenied",
		"credentialStagingReadOnly",
		"credentialStagingCleaned",
		"credentialFilesPinned",
		"noSecretFds",
		"observerUnixOnly",
		"dialerOnlyTcpNetwork",
		"guardNftDriftContained",
		"fourRolesContinuouslyFenced",
		"peerSigstopContained",
		"peerSigkillContained",
		"productionReady",
	])
		assert.match(shell, new RegExp(marker));
	assert.match(shell, /systemd-creds encrypt --with-key=host/);
	assert.match(shell, /nft flush set inet posta_authority_egress allowed_v4/);
	assert.match(shell, /contain_external_uid posta-coordinator/);
	assert.match(shell, /contain_external_uid posta-authority-egress-dialer/);
	assert.match(shell, /! systemctl is-active --quiet "\$target"/);
	assert.match(shell, /systemctl show -P ActiveState "\$unit"/);
	assert.match(shell, /systemctl show -P Job "\$unit"/);
	assert.match(shell, /systemctl show -P MainPID "\$unit"/);
	assert.match(shell, /systemctl show -P ControlPID "\$unit"/);
	assert.match(shell, /inactive\|failed/);
	assert.match(shell, /test "\$main_pid" = 0/);
	assert.match(shell, /test "\$control_pid" = 0/);
	assert.match(shell, /"\$quiescent"/);
	assert.match(
		read("posta-authority-observed-closed.target"),
		/^BindsTo=.*posta-authority-observed-supervisor\.service.*posta-authority-observer\.service/m,
	);
	const supervisor = readFileSync(
		"scripts/posta-authority-observed-supervisor.py",
		"utf8",
	);
	const launcher = readFileSync(
		"scripts/posta-authority-observed-peer.py",
		"utf8",
	);
	assert.match(supervisor, /def exact_uid_inventory\(/);
	assert.match(supervisor, /os\.pidfd_open\(pid\)/);
	assert.match(supervisor, /dialer_uid not in protected/);
	assert.match(supervisor, /module\.executable_identity = executable_identity/);
	assert.match(launcher, /credential_gid in groups\) == \(own == "observer"\)/);
	assert.match(shell, /HTTP\/1\.1 503 Service Unavailable/);
	assert.match(authority, /issuedAt: observedAt/);
	assert.match(authority, /expiresAt: validUntil/);
	assert.doesNotMatch(authority, /new Set\(|seen\.has|seen\.add/);
	assert.match(
		shell,
		/for role in posta-coordinator posta-receiver posta-worker posta-authority-observer/,
	);
});

test("opt-in executes and cleans authority-observed CLOSED under Docker/systemd", {
	skip:
		process.env.POSTA_RUN_AUTHORITY_OBSERVED_CLOSED_SYSTEMD_FIXTURE !== "1"
			? "set POSTA_RUN_AUTHORITY_OBSERVED_CLOSED_SYSTEMD_FIXTURE=1"
			: false,
	timeout: 300_000,
}, () => {
	const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
	const image = `posta-authority-observed-systemd:${suffix}`;
	const container = `posta-authority-observed-${suffix}`;
	const workspace = realpathSync(process.cwd());
	const invoke = (args, timeout = 120_000) =>
		spawnSync("docker", args, {
			cwd: workspace,
			encoding: "utf8",
			maxBuffer: 12 * 1024 * 1024,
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
		run(["exec", container, "mount", "--make-shared", "/run"]);
		run([
			"exec",
			container,
			"sh",
			"-c",
			'printf "%s\\n" disposable-authority-observed > /run/posta-authority-observed-fixture-only',
		]);
		const result = run(
			[
				"exec",
				container,
				"bash",
				"/app/tests/linux/run-authority-observed-closed-generation-fixture.sh",
			],
			240_000,
		);
		for (const marker of [
			'"mutualTlsObserved":true',
			'"challengeBound":true',
			'"credentialStagingReadOnly":true',
			'"credentialStagingCleaned":true',
			'"credentialFilesPinned":true',
			'"noSecretFds":true',
			'"observerUnixOnly":true',
			'"dialerOnlyTcpNetwork":true',
			'"guardNftDriftContained":true',
			'"fourRolesContinuouslyFenced":true',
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
			"authority-observed fixture and cleanup failed",
			{ cause: primaryError },
		);
	if (primaryError) throw primaryError;
	if (cleanupErrors.length)
		throw new AggregateError(
			cleanupErrors,
			"authority-observed fixture cleanup failed",
		);
});
