import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";

const directory = "infra/aws/candidates/paired";
const read = (name) => readFileSync(`${directory}/${name}`, "utf8");
const active = (text) =>
	text
		.split(/\r?\n/)
		.filter((line) => line && !line.startsWith("#"))
		.join("\n");
const property = (text, key) =>
	active(text)
		.split("\n")
		.filter((line) => line.startsWith(`${key}=`))
		.map((line) => line.slice(key.length + 1));

test("paired candidate keeps supervisor outside and all synthetic roles inside the fixed slice", () => {
	const supervisor = read("posta-coordinator-supervisor.service");
	assert.deepEqual(property(supervisor, "Slice"), []);
	assert.equal(active(supervisor).includes("[Install]"), false);
	assert.equal(active(supervisor).includes("Type=notify"), true);
	assert.equal(active(supervisor).includes("WatchdogSec=3s"), true);
	assert.equal(active(supervisor).includes("Restart=no"), true);
	assert.deepEqual(property(supervisor, "Requires"), [
		"system-posta.slice posta-mediator-preflight.service",
	]);
	assert.deepEqual(property(supervisor, "After"), [
		"system-posta.slice posta-mediator-preflight.service",
	]);
	assert.deepEqual(property(supervisor, "ExecStart"), [
		"/usr/bin/python3 -I -B /opt/posta-supervisor/lib/posta-supervisor-allowlisted.py",
	]);
	const slice = read("system-posta.slice");
	assert.equal(active(slice).includes("[Install]"), false);
	assert.deepEqual(property(slice, "StopWhenUnneeded"), ["yes"]);
	for (const name of [
		"posta-coordinator.service",
		"posta-receiver.service",
		"posta-worker.service",
	]) {
		const unit = read(name);
		assert.deepEqual(property(unit, "Slice"), ["system-posta.slice"], name);
		assert.deepEqual(property(unit, "Restart"), ["no"], name);
		assert.equal(active(unit).includes("[Install]"), false, name);
		assert.equal(unit.includes("NODE_ENV=test POSTA_TEST_SLICE=1"), true, name);
		assert.equal(
			unit.includes("/opt/posta-runtime/roles/paired-peer-role-fixture.py"),
			true,
			name,
		);
	}
});

test("paired dependencies bind every role to the external supervisor without a coordinator readiness cycle", () => {
	const coordinator = read("posta-coordinator.service");
	const receiver = read("posta-receiver.service");
	const worker = read("posta-worker.service");
	const socket = read("posta-receiver.socket");
	assert.deepEqual(property(coordinator, "BindsTo"), [
		"posta-coordinator-supervisor.service",
	]);
	assert.deepEqual(property(coordinator, "After"), [
		"posta-coordinator-supervisor.service",
	]);
	for (const [name, unit] of [
		["receiver", receiver],
		["worker", worker],
	]) {
		assert.equal(
			property(unit, "BindsTo")[0]
				.split(" ")
				.includes("posta-coordinator-supervisor.service"),
			true,
			name,
		);
		assert.equal(
			property(unit, "BindsTo")[0]
				.split(" ")
				.includes("posta-coordinator.service"),
			true,
			name,
		);
		assert.equal(
			property(unit, "After")[0]
				.split(" ")
				.includes("posta-coordinator-supervisor.service"),
			true,
			name,
		);
		assert.equal(
			property(unit, "After")[0]
				.split(" ")
				.includes("posta-coordinator.service"),
			false,
			name,
		);
	}
	assert.equal(
		property(socket, "BindsTo")[0]
			.split(" ")
			.includes("posta-coordinator-supervisor.service"),
		true,
	);
	assert.equal(
		property(socket, "BindsTo")[0]
			.split(" ")
			.includes("posta-coordinator.service"),
		true,
	);
	assert.deepEqual(property(socket, "After"), [
		"posta-coordinator-supervisor.service",
	]);
});

test("paired candidate has no operational database, AWS or send configuration", () => {
	const directives = [
		"posta-coordinator-supervisor.service",
		"posta-coordinator.service",
		"posta-receiver.service",
		"posta-worker.service",
		"posta-receiver.socket",
	]
		.map((name) => active(read(name)))
		.join("\n");
	assert.equal(
		/DATABASE|SEND_ENABLED|TEST_SEND_ENABLED|AWS_|SES_|SQS|DynamoDB|EnvironmentFile/.test(
			directives,
		),
		false,
	);
});

test("paired candidate grants principal and spool paths only to the coordinator", () => {
	const coordinator = read("posta-coordinator.service");
	const receiver = read("posta-receiver.service");
	const worker = read("posta-worker.service");
	assert.deepEqual(property(coordinator, "ReadWritePaths"), [
		"-/opt/posta/data -/var/lib/posta-coordinator",
	]);
	assert.deepEqual(property(coordinator, "InaccessiblePaths"), []);
	for (const [name, unit] of [
		["receiver", receiver],
		["application/worker", worker],
	]) {
		assert.deepEqual(
			property(unit, "InaccessiblePaths"),
			["-/opt/posta/data -/var/lib/posta-coordinator"],
			name,
		);
		assert.deepEqual(property(unit, "ReadWritePaths"), [], name);
	}
});

test("root-owned role policy pins every effective service command and hook", () => {
	const policy = JSON.parse(read("posta-role-policy.json"));
	assert.equal(policy.version, 3);
	assert.deepEqual(policy.artifacts, {
		"/opt/posta-runtime/roles/paired-peer-role-fixture.py":
			"8aa37a31691d4df8feb042e713b15bba8d80ffa4b2bd6567c31aead6121a8e93",
		"/opt/posta-runtime/roles/posta-intake-peer.py":
			"2f5bc84be5445ad071ce79b9138edd839b9e249b95997fc1380e3c70d509925f",
	});
	assert.deepEqual(policy.fragments, {
		"posta-coordinator-supervisor.service":
			"9a0a5a27603848c6604d7015af32add0659c44749b3aaab47185adb5ad09ad5e",
		"posta-coordinator.service":
			"93c4a49b1c1683a5c2a130550764997bc1388e0b3b69a31fba47b5e6f9dc3c21",
		"posta-mediator-preflight.service":
			"73f11e310f97de0b1c3fdff9d7a643abc5094245280db243df8935971b32ff03",
		"posta-receiver.service":
			"b3fd8b2d3ec576140224fbad6cb410e78d37be100da78e897cae3e69af02b1fa",
		"posta-worker.service":
			"cd75c20882e444909163ef0d4cf68519b8b3fa9a437e8cf2605bcb389cd3a0a8",
	});
	for (const [name, digest] of Object.entries(policy.fragments))
		assert.equal(createHash("sha256").update(readFileSync(`${directory}/${name}`)).digest("hex"), digest, name);
	assert.deepEqual(Object.keys(policy.units).sort(), [
		"posta-coordinator.service",
		"posta-receiver.service",
		"posta-worker.service",
	]);
	for (const [name, hooks] of Object.entries(policy.units)) {
		assert.equal(hooks.ExecStart.length, 1, name);
		assert.equal(hooks.ExecStart[0].path, "/usr/bin/python3", name);
		assert.equal(hooks.ExecStart[0].argv[0], hooks.ExecStart[0].path, name);
		assert.equal(hooks.ExecStart[0].ignoreFailure, false, name);
		assert.equal(hooks.ExecStart[0].argv.some((item) => item.includes("/opt/posta/current")), false, name);
		for (const item of hooks.ExecStart[0].argv.filter((value) => value.startsWith("/opt/")))
			assert.equal(typeof policy.artifacts[item], "string", `${name}:${item}`);
		for (const hook of ["ExecCondition", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost"])
			assert.deepEqual(hooks[hook], [], `${name}:${hook}`);
		assert.equal(property(read(name), "ExecStart")[0], hooks.ExecStart[0].argv.join(" "), name);
	}
});

test("disposable Node fixture requires sustained coordinator and receiver watchdogs", () => {
	const fixture = readFileSync("tests/linux/run-paired-node-fixture.sh", "utf8");
	assert.equal((fixture.match(/WatchdogSec=3s/g) ?? []).length, 2);
	assert.equal((fixture.match(/Environment=NODE_ENV=test FIXTURE_WATCHDOG=1/g) ?? []).length, 2);
	assert.match(fixture, /ExecStartPre=\/bin\/sleep 2/);
	assert.match(fixture, /sleep 4\nsystemctl is-active --quiet posta-coordinator\.service/);
	const coordinator = readFileSync(
		"tests/helpers/remote-worker-coordinator-child.mjs",
		"utf8",
	);
	assert.match(coordinator, /root\.assertPeerFresh\(Date\.now\(\), 2000\)/);
	assert.match(coordinator, /writeSync\(notifyFd, 'WATCHDOG=1'\)/);
});

test("allowlisted supervisor fixture delays one fixed role within a bounded startup", () => {
	const fixture = readFileSync(
		"tests/linux/run-allowlisted-supervisor-fixture.sh",
		"utf8",
	);
	assert.match(fixture, /WatchdogSec=3s/);
	assert.match(fixture, /TimeoutStartSec=30s/);
	assert.match(fixture, /ExecStartPre=\/usr\/bin\/sleep 2/);
	assert.match(fixture, /sleep 4/);
	assert.match(fixture, /generation\.dirty/);
	assert.match(fixture, /ActiveState posta-coordinator-supervisor\.service/);
	assert.match(fixture, /verify-role-data-boundary\.py","coordinator"/);
	assert.match(fixture, /verify-role-data-boundary\.py \$name/);
	assert.match(fixture, /ReadWritePaths=\/opt\/posta\/data \/var\/lib\/posta-coordinator/);
	assert.match(fixture, /InaccessiblePaths=\/opt\/posta\/data \/var\/lib\/posta-coordinator/);
	assert.match(fixture, /POSTA_TAMPER_ROLE/);
	assert.match(fixture, /POSTA_TAMPER_SUPERVISOR/);
	assert.match(fixture, /POSTA_EXTRA_ROLE_PROCESS/);
	assert.match(fixture, /POSTA_WEAKEN_ROLE_SANDBOX/);
	assert.match(fixture, /POSTA_TAMPER_ROLE_UNIT/);
	assert.match(fixture, /POSTA_EXTRA_COORDINATOR_UID_PROCESS/);
	assert.match(fixture, /setpriv --reuid/);
	assert.match(fixture, /external coordinator UID process/);
	assert.match(fixture, /PrivateNetwork=no/);
	assert.match(fixture, /posta-worker\.service\/cgroup\.procs/);
	assert.match(fixture, /prepare-supervisor-integrity\.py/);
	assert.match(fixture, /altered after startup/);
});
