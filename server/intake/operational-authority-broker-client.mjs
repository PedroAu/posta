// Fixed Unix client for the CLOSED authority broker candidate.  This module
// does not open the main database, spool, AWS, SQS or SES and never turns a
// broker response into an operational gate.  Mutations are single-flight and
// a transport timeout permanently latches the client until explicit observe
// calls reconcile the durable broker ledger.
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { createConnection } from "node:net";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	readSync,
} from "node:fs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () => new Error("operational authority broker client unavailable");
const protocol = "POSTA_INTAKE_AUTHORITY_BROKER_CLOSED_V1";
const brokerSocketPath = "/run/posta-intake-authority-broker/control.sock";
const writerSocketPath = "/run/posta-intake-authority/fence.sock";
const peerHelperPath = "/opt/posta/libexec/posta-authority-broker-peer.py";
const credentialDirectory = "/run/credentials/posta-intake-coordinator.service";
const configPath = `${credentialDirectory}/posta-intake-authority-broker-config`;
const keyPath = `${credentialDirectory}/posta-intake-authority-broker-key`;
const helperHashPath = `${credentialDirectory}/posta-intake-authority-broker-peer-sha256`;
const maxFrame = 65_536;
const id = /^[A-Za-z0-9._:-]{1,128}$/;
const digest = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const requestId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const operations = new Set(["reserve", "confirm", "cancel"]);
const observationOperations = new Set(["observe-reserve", "observe-confirm", "observe-cancel"]);

const falseGates = Object.freeze({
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

function canonical(value) {
	function sort(input) {
		if (Array.isArray(input)) return input.map(sort);
		if (!input || typeof input !== "object") return input;
		return Object.fromEntries(Object.keys(input).sort().map((name) => [name, sort(input[name])]));
	}
	return Buffer.from(`${JSON.stringify(sort(value))}\n`, "ascii");
}

function exact(value, fields) {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== [...fields].sort().join(",")) throw unavailable();
	return value;
}

function signed(value, key) {
	return { body: value, mac: createHmac("sha256", key).update(canonical(value)).digest("hex") };
}

function verifyEnvelope(value, key) {
	const envelope = exact(value, ["body", "mac"]);
	if (typeof envelope.mac !== "string" || !digest.test(envelope.mac)) throw unavailable();
	const expected = createHmac("sha256", key).update(canonical(envelope.body)).digest();
	const actual = Buffer.from(envelope.mac, "hex");
	if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw unavailable();
	return envelope.body;
}

function anchor(value) {
	const result = exact(value, [
		"protocol", "installationId", "storeId", "generationId", "epochId",
		"coordinatorUid", "brokerUid", "writerUid", "brokerSocketPath", "writerSocketPath",
	]);
	if (
		result.protocol !== protocol ||
		![result.installationId, result.storeId, result.generationId, result.epochId].every((value) => typeof value === "string" && id.test(value)) ||
		![result.coordinatorUid, result.brokerUid, result.writerUid].every((value) => Number.isSafeInteger(value) && value > 0) ||
		new Set([result.coordinatorUid, result.brokerUid, result.writerUid]).size !== 3 ||
		result.brokerSocketPath !== brokerSocketPath ||
		typeof result.writerSocketPath !== "string" ||
		result.writerSocketPath !== writerSocketPath
	) throw unavailable();
	return Object.freeze({ ...result });
}

function request(value) {
	const result = exact(value, [
		"protocol", "requestId", "operation", "operationId",
		"expectedPosition", "expectedCommitment", "nextPosition", "nextCommitment",
	]);
	if (
		result.protocol !== protocol || typeof result.requestId !== "string" || !requestId.test(result.requestId) ||
		(!operations.has(result.operation) && !observationOperations.has(result.operation)) ||
		typeof result.operationId !== "string" || !id.test(result.operationId) ||
		typeof result.expectedPosition !== "string" || !decimal.test(result.expectedPosition) ||
		typeof result.expectedCommitment !== "string" || !digest.test(result.expectedCommitment)
	) throw unavailable();
	if (result.operation === "confirm" || result.operation === "observe-confirm") {
		if (typeof result.nextPosition !== "string" || !decimal.test(result.nextPosition) || BigInt(result.nextPosition) !== BigInt(result.expectedPosition) + 1n || typeof result.nextCommitment !== "string" || !digest.test(result.nextCommitment)) throw unavailable();
	} else if (result.nextPosition !== null || result.nextCommitment !== null) throw unavailable();
	return Object.freeze({ ...result });
}

function response(value, original) {
	const result = exact(value, [
		"protocol", "requestId", "operationId", "remoteState", "reason",
		"headPosition", "headCommitment", "authorityCurrent", "authorityHeadVerified",
		"recoveryValidated", "clean", "admission", "ack", "deletePermitted",
		"retryPermitted", "send", "productionReady",
	]);
	if (
		result.protocol !== protocol || result.requestId !== original.requestId || result.operationId !== original.operationId ||
		!["RESERVED", "CONFIRMED", "CANCELLED", "REJECTED", "ABSENT", "UNCERTAIN"].includes(result.remoteState) ||
		Object.keys(falseGates).some((field) => result[field] !== false) ||
		(result.remoteState === "UNCERTAIN") !== (result.reason === "TRANSPORT_UNKNOWN") ||
		(result.remoteState === "ABSENT") !== (result.reason === "OPERATION_ABSENT") ||
		(result.remoteState === "REJECTED") !== ["HEAD_MISMATCH", "HEAD_RESERVED"].includes(result.reason) ||
		(!["UNCERTAIN", "ABSENT", "REJECTED"].includes(result.remoteState) && result.reason !== null)
	) throw unavailable();
	if (result.remoteState === "UNCERTAIN") {
		if (result.headPosition !== null || result.headCommitment !== null) throw unavailable();
	} else if (typeof result.headPosition !== "string" || !decimal.test(result.headPosition) || typeof result.headCommitment !== "string" || !digest.test(result.headCommitment)) throw unavailable();
	return Object.freeze({ ...result });
}

function closedUnknown(original) {
	return Object.freeze({
		protocol,
		requestId: original.requestId,
		operationId: original.operationId,
		remoteState: "UNCERTAIN",
		reason: "TRANSPORT_UNKNOWN",
		headPosition: null,
		headCommitment: null,
		...falseGates,
	});
}

function readFixed(path, { size, maxSize = size, mode = 0o400, ownerUid = process.geteuid?.(), ownerGid = process.getegid?.(), production }) {
	if (!production) return readFileSync(path);
	// systemd LoadCredential may retain GID 0. Mode 0400 still grants access
	// only to the exact service UID; executable/source pins remain root:root.
	const acceptedGroup = (gid) => gid === ownerGid || (mode === 0o400 && ownerUid > 0 && gid === 0);
	let descriptor;
	try {
		const edge = lstatSync(path);
		if (!edge.isFile() || edge.nlink !== 1 || edge.uid !== ownerUid || !acceptedGroup(edge.gid) || (edge.mode & 0o777) !== mode || edge.size < size || edge.size > maxSize) throw unavailable();
		descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_CLOEXEC);
		const opened = fstatSync(descriptor);
		if (!opened.isFile() || opened.nlink !== 1 || opened.uid !== ownerUid || !acceptedGroup(opened.gid) || opened.gid !== edge.gid || (opened.mode & 0o777) !== mode || opened.size !== edge.size || opened.ino !== edge.ino || opened.dev !== edge.dev) throw unavailable();
		const checked = Buffer.alloc(opened.size);
		let offset = 0;
		while (offset < checked.length) {
			const count = readSync(descriptor, checked, offset, checked.length - offset, offset);
			if (count <= 0) throw unavailable();
			offset += count;
		}
		const afterFd = fstatSync(descriptor);
		const after = lstatSync(path);
		const stableFields = ["ino", "dev", "size", "mode", "uid", "gid", "nlink", "mtimeMs", "ctimeMs"];
		if (stableFields.some((field) => afterFd[field] !== opened[field] || after[field] !== opened[field] || edge[field] !== opened[field])) throw unavailable();
		return checked;
	} catch { throw unavailable(); } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

function readRootPinned(path) {
	let current = path;
	while (current !== "/") {
		const parent = current.slice(0, current.lastIndexOf("/")) || "/";
		const edge = lstatSync(parent);
		if (!edge.isDirectory() || edge.uid !== 0 || (edge.mode & 0o022) !== 0) throw unavailable();
		current = parent;
	}
	return readFixed(path, { size: 1, maxSize: 1_048_576, mode: 0o444, ownerUid: 0, ownerGid: 0, production: true });
}

function productionRole() {
	if (
		process.platform !== "linux" || process.env.NODE_ENV !== "production" || process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.POSTA_INTAKE_AUTHORITY_BROKER_CLIENT !== "1" || process.env.AWS_LAMBDA_FUNCTION_NAME || process.argv.length !== 2 ||
		![process.getuid?.(), process.geteuid?.(), process.getgid?.(), process.getegid?.()].every((value) => Number.isSafeInteger(value) && value > 0)
	) throw unavailable();
}

function loadProduction() {
	productionRole();
	const config = anchor(parseStrictJson(readFixed(configPath, { size: 1, maxSize: 4096, production: true }), { maxBytes: 4096, maxDepth: 8 }));
	if (config.coordinatorUid !== process.geteuid()) throw unavailable();
	const key = readFixed(keyPath, { size: 32, production: true });
	const expectedHelperHash = readFixed(helperHashPath, { size: 64, maxSize: 64, production: true }).toString("ascii");
	if (!/^[a-f0-9]{64}$/.test(expectedHelperHash)) throw unavailable();
	const helper = readRootPinned(peerHelperPath);
	if (createHash("sha256").update(helper).digest("hex") !== expectedHelperHash) throw unavailable();
	return { config, key };
}

function frame(socket, body, key, deadline) {
	const payload = Buffer.from(`${JSON.stringify(signed(body, key))}\n`, "ascii");
	if (payload.length > maxFrame) throw unavailable();
	return new Promise((resolve, reject) => {
		let bytes = Buffer.alloc(0);
		let settled = false;
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			bytes.fill(0);
			if (error) reject(error); else resolve(value);
		};
		const timer = setTimeout(() => finish(unavailable()), Math.max(1, deadline - performance.now()));
		socket.setTimeout(Math.max(1, deadline - performance.now()), () => finish(unavailable()));
		socket.on("data", (chunk) => {
			if (settled || bytes.length + chunk.length > maxFrame) return finish(unavailable());
			bytes = Buffer.concat([bytes, chunk]);
			const index = bytes.indexOf(10);
			if (index < 0) return;
			if (index !== bytes.length - 1) return finish(unavailable());
			try { finish(null, verifyEnvelope(parseStrictJson(bytes.subarray(0, index), { maxBytes: maxFrame, maxDepth: 8 }), key)); } catch { finish(unavailable()); }
		});
		socket.once("error", () => finish(unavailable()));
		socket.once("close", () => { if (!settled) finish(unavailable()); });
		socket.write(payload, (error) => { payload.fill(0); if (error) finish(unavailable()); });
	});
}

export function createOperationalAuthorityBrokerClient(...unexpected) {
	if (unexpected.length !== 0) throw unavailable();
	const { config, key } = loadProduction();
	return createClient(config, key, undefined, 400, true);
}

export function createAuthorityBrokerClientFixture(input, ...unexpected) {
	if (process.env.NODE_ENV !== "test" || process.env.POSTA_TEST_SLICE !== "1" || unexpected.length !== 0) throw unavailable();
	if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).sort().join(",") !== "anchor,key,socketPath,timeoutMs") throw unavailable();
	const config = anchor(input.anchor);
	if (!Buffer.isBuffer(input.key) || input.key.length !== 32 || typeof input.socketPath !== "string" || !Number.isFinite(input.timeoutMs) || input.timeoutMs < 5 || input.timeoutMs > 10_000) throw unavailable();
	return createClient(config, Buffer.from(input.key), input.socketPath, input.timeoutMs, false);
}

function frameViaPeerHelper(body, key, deadline) {
	return new Promise((resolve, reject) => {
		const child = spawn("/usr/bin/python3", ["-I", peerHelperPath], {
			stdio: ["pipe", "pipe", "ignore"],
			env: { NODE_ENV: "production", POSTA_INTAKE_AUTHORITY_BROKER_CLIENT: "1" },
		});
		let bytes = Buffer.alloc(0);
		let settled = false;
		const finish = (error, value) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			bytes.fill(0);
			if (error) {
				child.kill("SIGKILL");
				reject(error);
			} else resolve(value);
		};
		const timer = setTimeout(() => finish(unavailable()), Math.max(1, deadline - performance.now()));
		child.once("error", () => finish(unavailable()));
		child.once("exit", (code) => { if (!settled && code !== 0) finish(unavailable()); });
		child.stdout.on("data", (chunk) => {
			if (settled || bytes.length + chunk.length > maxFrame) return finish(unavailable());
			bytes = Buffer.concat([bytes, chunk]);
			const index = bytes.indexOf(10);
			if (index < 0) return;
			if (index !== bytes.length - 1) return finish(unavailable());
			try { finish(null, verifyEnvelope(parseStrictJson(bytes.subarray(0, index), { maxBytes: maxFrame, maxDepth: 8 }), key)); } catch { finish(unavailable()); }
		});
		const payload = Buffer.from(`${JSON.stringify(signed(body, key))}\n`, "ascii");
		if (payload.length > maxFrame) return finish(unavailable());
		child.stdin.end(payload, () => payload.fill(0));
	});
}

function createClient(config, key, socketPath = brokerSocketPath, timeoutMs = 400, usePeerHelper = false) {
	let closed = false;
	let uncertain = false;
	let busy = false;
	const pending = new Set();
	const acceptResponse = (value, original) => {
		const result = response(value, original);
		// A signed response may still report an unknown remote outcome. Keep the
		// same mutation barrier as a locally lost response, across observations.
		if (result.remoteState === "UNCERTAIN") uncertain = true;
		return result;
	};
	const assertOpen = (observation) => {
		if (closed || busy || (!observation && uncertain)) throw unavailable();
	};
	const call = (operation, operationId, expectedPosition, expectedCommitment, nextPosition = null, nextCommitment = null, observation = false) => {
		assertOpen(observation);
		const original = request({ protocol, requestId: randomUUID(), operation, operationId, expectedPosition, expectedCommitment, nextPosition, nextCommitment });
		busy = true;
		const promise = new Promise((resolve) => {
			const deadline = performance.now() + timeoutMs;
			if (usePeerHelper) {
				const finish = (value) => {
					if (!pending.has(promise)) return;
					pending.delete(promise);
					busy = false;
					resolve(value);
				};
				frameViaPeerHelper(original, key, deadline).then((value) => {
					try { finish(acceptResponse(value, original)); } catch { uncertain = true; finish(closedUnknown(original)); }
				}, () => { uncertain = true; finish(closedUnknown(original)); });
				return;
			}
			const socket = createConnection({ path: socketPath });
			const finish = (value) => {
				if (!pending.has(promise)) return;
				pending.delete(promise);
				busy = false;
				socket.destroy();
				resolve(value);
			};
			socket.once("connect", async () => {
				try { finish(acceptResponse(await frame(socket, original, key, deadline), original)); }
				catch { uncertain = true; finish(closedUnknown(original)); }
			});
			socket.once("error", () => { uncertain = true; finish(closedUnknown(original)); });
			setTimeout(() => { if (pending.has(promise)) { uncertain = true; finish(closedUnknown(original)); } }, timeoutMs + 2);
		});
		pending.add(promise);
		promise.finally(() => pending.delete(promise)).catch(() => {});
		return promise;
	};
	const observe = (operation, operationId, expectedPosition, expectedCommitment, nextPosition = null, nextCommitment = null) => call(`observe-${operation}`, operationId, expectedPosition, expectedCommitment, nextPosition, nextCommitment, true);
	return Object.freeze({
		reserve: (operationId, position, commitment) => call("reserve", operationId, position, commitment),
		confirm: (operationId, position, commitment, nextPosition, nextCommitment) => call("confirm", operationId, position, commitment, nextPosition, nextCommitment),
		cancel: (operationId, position, commitment) => call("cancel", operationId, position, commitment),
		observe: (operation, operationId, position, commitment, nextPosition = null, nextCommitment = null) => observe(operation, operationId, position, commitment, nextPosition, nextCommitment),
		observeReserve: (operationId, position, commitment) => observe("reserve", operationId, position, commitment),
		observeConfirm: (operationId, position, commitment, nextPosition, nextCommitment) => observe("confirm", operationId, position, commitment, nextPosition, nextCommitment),
		observeCancel: (operationId, position, commitment) => observe("cancel", operationId, position, commitment),
		status: () => Object.freeze({ closed, busy, uncertain, pending: pending.size, ...falseGates }),
		async closeAndWait() { closed = true; await Promise.allSettled([...pending]); key.fill(0); return Object.freeze({ closed: true, uncertain, ...falseGates }); },
	});
}

