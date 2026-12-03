// Closed, inherited-FD-only protocol. The Python launcher authenticates exact
// systemd MainPIDs before exec. This layer accepts only health and close.
import { Socket } from "node:net";
import { parseStrictJson } from "./strict-json.mjs";

const capabilities = new WeakMap();
const unavailable = () => new Error("operational closed peer unavailable");
const MAX_FRAME = 512;
const replyFields = Object.freeze([
	"v",
	"id",
	"op",
	"status",
	"role",
	"workPermitted",
	"admission",
	"ack",
	"deletePermitted",
	"send",
]);

function exact(value, fields) {
	return (
		value &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		Object.keys(value).length === fields.length &&
		fields.every((field) => Object.hasOwn(value, field))
	);
}

function productionRole(role) {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_CLOSED_ROLE !== role ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.argv.length !== 2 ||
		![
			process.getuid?.(),
			process.geteuid?.(),
			process.getgid?.(),
			process.getegid?.(),
		].every((value) => Number.isSafeInteger(value) && value > 0)
	)
		throw unavailable();
}

function inheritedFd(name) {
	const value = process.env[name];
	if (!/^[3-9][0-9]*$/.test(value ?? "")) throw unavailable();
	const fd = Number.parseInt(value, 10);
	if (!Number.isSafeInteger(fd)) throw unavailable();
	return fd;
}

function transport(fd, onFrame) {
	const socket = new Socket({ fd, readable: true, writable: true });
	if (socket.remoteFamily || socket.localFamily) {
		socket.destroy();
		throw unavailable();
	}
	let buffer = Buffer.alloc(0);
	let finished = false;
	let finish;
	const closed = new Promise((resolve) => {
		finish = resolve;
	});
	const close = () => {
		if (finished) return;
		finished = true;
		buffer.fill(0);
		buffer = Buffer.alloc(0);
		socket.destroy();
		finish();
	};
	const send = (value, after) => {
		if (finished) throw unavailable();
		const body = Buffer.from(JSON.stringify(value));
		if (!body.length || body.length > MAX_FRAME) throw unavailable();
		const header = Buffer.alloc(4);
		header.writeUInt32BE(body.length);
		socket.write(Buffer.concat([header, body]), (error) => {
			body.fill(0);
			header.fill(0);
			if (error) close();
			else after?.();
		});
	};
	socket.on("data", (chunk) => {
		if (finished) return;
		try {
			if (buffer.length + chunk.length > MAX_FRAME + 4) throw unavailable();
			buffer = Buffer.concat([buffer, chunk]);
			if (buffer.length < 4) return;
			const length = buffer.readUInt32BE(0);
			if (length < 1 || length > MAX_FRAME) throw unavailable();
			if (buffer.length < length + 4) return;
			if (buffer.length > length + 4) throw unavailable();
			const body = Buffer.from(buffer.subarray(4));
			buffer.fill(0);
			buffer = Buffer.alloc(0);
			let value;
			try {
				value = parseStrictJson(body, { maxBytes: MAX_FRAME, maxDepth: 8 });
			} finally {
				body.fill(0);
			}
			onFrame(value, send, close);
		} catch {
			close();
		}
	});
	socket.once("error", close);
	socket.once("end", close);
	socket.once("close", close);
	return Object.freeze({ send, close, closed });
}

function createClient(fd, role) {
	let sequence = 0;
	let pending;
	const wire = transport(fd, (reply) => {
		if (
			!pending ||
			!exact(reply, replyFields) ||
			reply.v !== 1 ||
			reply.id !== sequence ||
			reply.op !== pending.op ||
			reply.status !== "closed" ||
			reply.role !== role ||
			["workPermitted", "admission", "ack", "deletePermitted", "send"].some(
				(field) => reply[field] !== false,
			)
		)
			throw unavailable();
		const current = pending;
		pending = undefined;
		current.resolve(Object.freeze({ ...reply }));
	});
	wire.closed.then(() => {
		pending?.reject(unavailable());
		pending = undefined;
	});
	const request = (op) => {
		if (pending || !["health", "close"].includes(op)) throw unavailable();
		const id = ++sequence;
		return new Promise((resolve, reject) => {
			pending = { op, resolve, reject };
			try {
				wire.send({ v: 1, id, op });
			} catch (error) {
				pending = undefined;
				reject(error);
			}
		});
	};
	return Object.freeze({
		health: () => request("health"),
		async close() {
			try {
				await request("close");
			} finally {
				wire.close();
			}
		},
		closed: wire.closed,
	});
}

export function loadOperationalClosedCoordinatorPeersCapability() {
	productionRole("coordinator");
	const receiverFd = inheritedFd("POSTA_CLOSED_RECEIVER_FD");
	const workerFd = inheritedFd("POSTA_CLOSED_WORKER_FD");
	if (receiverFd === workerFd) throw unavailable();
	const capability = Object.freeze(Object.create(null));
	capabilities.set(capability, {
		receiver: createClient(receiverFd, "receiver"),
		worker: createClient(workerFd, "worker"),
		consumed: false,
	});
	return capability;
}

export function consumeOperationalClosedCoordinatorPeers(capability) {
	const state = capabilities.get(capability);
	if (!state || state.consumed) throw unavailable();
	state.consumed = true;
	capabilities.delete(capability);
	return Object.freeze({ receiver: state.receiver, worker: state.worker });
}

export async function runOperationalClosedPeer(role, fdName) {
	productionRole(role);
	const fd = inheritedFd(fdName);
	let sequence = 0;
	let closing = false;
	let resolveClosed;
	const completed = new Promise((resolve) => {
		resolveClosed = resolve;
	});
	const wire = transport(fd, (request, send, close) => {
		if (
			closing ||
			!exact(request, ["v", "id", "op"]) ||
			request.v !== 1 ||
			!Number.isSafeInteger(request.id) ||
			request.id !== sequence + 1 ||
			!["health", "close"].includes(request.op)
		)
			throw unavailable();
		sequence = request.id;
		closing = request.op === "close";
		send(
			{
				v: 1,
				id: sequence,
				op: request.op,
				status: "closed",
				role,
				workPermitted: false,
				admission: false,
				ack: false,
				deletePermitted: false,
				send: false,
			},
			closing ? close : undefined,
		);
	});
	wire.closed.then(resolveClosed);
	await completed;
	if (!closing) throw unavailable();
	return Object.freeze({
		role,
		closed: true,
		workPermitted: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});
}
