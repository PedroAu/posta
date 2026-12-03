import { createHmac } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { parseStrictJson } from "../server/intake/strict-json.mjs";
import {
	createAuthorityBrokerClientFixture,
	createOperationalAuthorityBrokerClient,
} from "../server/intake/operational-authority-broker-client.mjs";

const protocol = "POSTA_INTAKE_AUTHORITY_BROKER_CLOSED_V1";
const key = Buffer.from("b".repeat(64), "hex");
process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";

function canonical(value) {
	return Buffer.from(`${JSON.stringify(Object.fromEntries(Object.keys(value).sort().map((name) => [name, value[name]])))}\n`, "ascii");
}

function envelope(body) {
	return {
		body,
		mac: createHmac("sha256", key).update(canonical(body)).digest("hex"),
	};
}

function response(request, remoteState, reason = null, headPosition = "0", headCommitment = "a".repeat(64)) {
	return envelope({
		protocol,
		requestId: request.requestId,
		operationId: request.operationId,
		remoteState,
		reason,
		headPosition: remoteState === "UNCERTAIN" ? null : headPosition,
		headCommitment: remoteState === "UNCERTAIN" ? null : headCommitment,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
}

function anchor(socketPath) {
	return {
		protocol,
		installationId: "installation-a",
		storeId: "store-a",
		generationId: "generation-a",
		epochId: "epoch-a",
		coordinatorUid: 21001,
		brokerUid: 21002,
		writerUid: 21003,
		brokerSocketPath: "/run/posta-intake-authority-broker/control.sock",
		writerSocketPath: "/run/posta-intake-authority/fence.sock",
	};
}

function frame(socket, body) {
	let bytes = Buffer.alloc(0);
	socket.on("data", (chunk) => {
		bytes = Buffer.concat([bytes, chunk]);
		const index = bytes.indexOf(10);
		if (index < 0) return;
		const request = parseStrictJson(bytes.subarray(0, index), { maxBytes: 65_536, maxDepth: 8 }).body;
		body(request, socket);
	});
}

async function serverFor(handler) {
	const root = await mkdtemp(join(tmpdir(), "posta-broker-client-"));
	const path = join(root, "broker.sock");
	const server = createServer((socket) => frame(socket, handler));
	await new Promise((resolve) => server.listen(path, resolve));
	return {
		path,
		server,
		async close() {
			await new Promise((resolve) => server.close(resolve));
			await rm(root, { recursive: true, force: true });
		},
	};
}

test("production client is zero-argument and fails closed outside its systemd role", () => {
	assert.throws(() => createOperationalAuthorityBrokerClient(), /unavailable/);
	const source = readFileSync("server/intake/operational-authority-broker-client.mjs", "utf8");
	const helper = readFileSync("scripts/posta-authority-broker-peer.py", "utf8");
	const unit = readFileSync("infra/aws/candidates/paired/posta-intake-coordinator.service", "utf8");
	assert.match(source, /posta-authority-broker-peer\.py/);
	assert.match(helper, /SCM_CREDENTIALS/);
	assert.match(helper, /recvmsg/);
	assert.match(helper, /O_NOFOLLOW/);
	assert.match(helper, /WRITER_SOCKET_PATH/);
	assert.match(helper, /posta-intake-authority\/fence\.sock/);
	assert.match(helper, /assert_socket_path/);
	assert.doesNotMatch(unit, /posta-intake-authority-broker-peer-sha256/);
	assert.doesNotMatch(unit, /posta-authority-broker-peer\.py/);
	assert.match(unit, /posta-authority-v2-dispatch-unix-peer-sha256/);
	assert.match(unit, /posta-authority-v2-dispatch-unix-peer\.py/);
});

test("fixture client authenticates a reserve response and keeps all gates closed", async () => {
	const socket = await serverFor((request, connection) => {
		const expected = createHmac("sha256", key).update(canonical(request)).digest("hex");
		assert.equal(typeof expected, "string");
		connection.end(`${JSON.stringify(response(request, "RESERVED"))}\n`);
	});
	try {
		const client = createAuthorityBrokerClientFixture({ anchor: anchor(socket.path), key, socketPath: socket.path, timeoutMs: 500 });
		const result = await client.reserve("operation-a", "0", "a".repeat(64));
		assert.equal(result.remoteState, "RESERVED");
		assert.equal(result.admission, false);
		assert.equal(client.status().authorityCurrent, false);
		await client.closeAndWait();
	} finally {
		await socket.close();
	}
});

test("timeout latches uncertainty and only an explicit observe can proceed", async () => {
	let calls = 0;
	const socket = await serverFor((request, connection) => {
		calls += 1;
		if (request.operation === "reserve") return;
		connection.end(`${JSON.stringify(response(request, "ABSENT", "OPERATION_ABSENT"))}\n`);
	});
	try {
		const client = createAuthorityBrokerClientFixture({ anchor: anchor(socket.path), key, socketPath: socket.path, timeoutMs: 30 });
		const uncertain = await client.reserve("operation-lost", "0", "a".repeat(64));
		assert.equal(uncertain.remoteState, "UNCERTAIN");
		assert.equal(client.status().uncertain, true);
		assert.throws(() => client.reserve("operation-two", "0", "a".repeat(64)), /unavailable/);
		const observed = await client.observeReserve("operation-lost", "0", "a".repeat(64));
		assert.equal(observed.remoteState, "ABSENT");
		assert.equal(calls, 2);
		await client.closeAndWait();
	} finally {
		await socket.close();
	}
});

test("forged response and invalid socket identity fail closed as uncertainty", async () => {
	const socket = await serverFor((request, connection) => {
		const forged = response(request, "CONFIRMED", null, "1", "b".repeat(64));
		forged.mac = "0".repeat(64);
		connection.end(`${JSON.stringify(forged)}\n`);
	});
	try {
		const client = createAuthorityBrokerClientFixture({ anchor: anchor(socket.path), key, socketPath: socket.path, timeoutMs: 500 });
		const result = await client.confirm("operation-a", "0", "a".repeat(64), "1", "b".repeat(64));
		assert.equal(result.remoteState, "UNCERTAIN");
		assert.equal(client.status().productionReady, false);
		await client.closeAndWait();
	} finally {
		await socket.close();
	}
});

test("authenticated remote uncertainty blocks mutations through observation and shutdown", async () => {
	const received = [];
	const socket = await serverFor((request, connection) => {
		received.push(request.operation);
		connection.end(`${JSON.stringify(response(request,
			request.operation === "observe-reserve" ? "RESERVED" : "UNCERTAIN",
			request.operation === "observe-reserve" ? null : "TRANSPORT_UNKNOWN"))}\n`);
	});
	try {
		const client = createAuthorityBrokerClientFixture({ anchor: anchor(socket.path), key, socketPath: socket.path, timeoutMs: 500 });
		assert.equal((await client.reserve("operation-unknown", "0", "a".repeat(64))).remoteState, "UNCERTAIN");
		assert.equal(client.status().uncertain, true);
		assert.throws(() => client.reserve("operation-next", "0", "a".repeat(64)), /unavailable/);
		assert.equal((await client.observeReserve("operation-unknown", "0", "a".repeat(64))).remoteState, "RESERVED");
		assert.throws(() => client.confirm("operation-unknown", "0", "a".repeat(64), "1", "b".repeat(64)), /unavailable/);
		assert.equal((await client.closeAndWait()).uncertain, true);
		assert.deepEqual(received, ["reserve", "observe-reserve"]);
	} finally { await socket.close(); }
});

test("operation deadlines do not depend on the adjustable wall clock", async (t) => {
	const socket = await serverFor((request, connection) => {
		if (request.operationId === "clock-lost") return;
		connection.end(`${JSON.stringify(response(request, "RESERVED"))}\n`);
	});
	t.mock.method(Date, "now", () => { throw new Error("wall clock must not determine an operation deadline"); });
	const client = createAuthorityBrokerClientFixture({ anchor: anchor(socket.path), key, socketPath: socket.path, timeoutMs: 100 });
	try {
		assert.equal((await client.reserve("clock-ok", "0", "a".repeat(64))).remoteState, "RESERVED");
		assert.equal((await client.reserve("clock-lost", "0", "a".repeat(64))).remoteState, "UNCERTAIN");
		assert.equal(client.status().uncertain, true);
	} finally {
		await client.closeAndWait();
		await socket.close();
	}
});
