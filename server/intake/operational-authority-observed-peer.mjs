// Inherited-FD-only protocol for the observed CLOSED generation. The complete
// operation allowlist is health/close; no domain payload is representable.
import { Socket } from "node:net";
import { operationalAttestedClosedEvidenceFields } from "./operational-attested-closed-contract.mjs";
import { observeOperationalAuthorityClosed } from "./operational-authority-observer.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () => new Error("authority observed peer unavailable");
const operations = Object.freeze(["health", "close"]);

function role(expected) {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_CLOSED_ROLE !== expected ||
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

function fd(name) {
	if (!/^[3-9][0-9]*$/.test(process.env[name] ?? "")) throw unavailable();
	return Number(process.env[name]);
}

function channel(descriptor, onMessage) {
	const socket = new Socket({ fd: descriptor, readable: true, writable: true });
	let bytes = Buffer.alloc(0);
	let resolveClosed;
	const closed = new Promise((resolve) => {
		resolveClosed = resolve;
	});
	const finish = () => {
		bytes.fill(0);
		bytes = Buffer.alloc(0);
		socket.destroy();
		resolveClosed();
	};
	socket.on("data", (chunk) => {
		try {
			if (bytes.length + chunk.length > 4096) throw unavailable();
			bytes = Buffer.concat([bytes, chunk]);
			const index = bytes.indexOf(10);
			if (index < 0) return;
			if (index !== bytes.length - 1) throw unavailable();
			const value = parseStrictJson(Buffer.from(bytes.subarray(0, index)), {
				maxBytes: 4096,
				maxDepth: 4,
			});
			bytes.fill(0);
			bytes = Buffer.alloc(0);
			onMessage(value, (reply, close = false) => {
				const output = Buffer.from(`${JSON.stringify(reply)}\n`);
				if (output.length > 4096) throw unavailable();
				socket.write(output, (error) => {
					output.fill(0);
					if (error || close) finish();
				});
			});
		} catch {
			finish();
		}
	});
	socket.once("error", finish);
	socket.once("end", finish);
	socket.once("close", resolveClosed);
	return Object.freeze({
		closed,
		send(value) {
			const output = Buffer.from(`${JSON.stringify(value)}\n`);
			if (output.length > 4096) throw unavailable();
			socket.write(output, (error) => {
				output.fill(0);
				if (error) finish();
			});
		},
		finish,
	});
}

function peerStatus(name, observation) {
	return Object.freeze({
		role: name,
		status: "closed",
		challengeBound: observation?.challengeBound === true,
		mutualTlsObserved: observation?.mutualTlsObserved === true,
		authorityObserved: observation?.authorityObserved === true,
		observationSequence: observation?.sequence ?? null,
		observedAt: observation?.observedAt ?? null,
		validUntil: observation?.validUntil ?? null,
		...Object.fromEntries(
			operationalAttestedClosedEvidenceFields.map((field) => [
				field,
				observation?.[field] ?? null,
			]),
		),
		reconciliationRequired: true,
		physicalTableBound: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});
}

async function runPeer(name, observation, expiration) {
	role(name);
	let sequence = 0;
	let closing = false;
	const wire = channel(
		fd(`POSTA_CLOSED_${name.toUpperCase()}_FD`),
		(request, reply) => {
			if (
				closing ||
				!request ||
				typeof request !== "object" ||
				Array.isArray(request) ||
				Object.keys(request).sort().join(",") !== "id,op" ||
				request.id !== sequence + 1 ||
				!operations.includes(request.op)
			)
				throw unavailable();
			sequence = request.id;
			closing = request.op === "close";
			const current =
				typeof observation === "function" ? observation() : observation;
			reply(
				{ id: sequence, op: request.op, ...peerStatus(name, current) },
				closing,
			);
		},
	);
	if (expiration) {
		const expired = await Promise.race([
			wire.closed.then(() => false),
			expiration.then(() => true),
		]);
		if (expired) {
			wire.finish();
			await wire.closed;
			throw unavailable();
		}
	} else await wire.closed;
	if (!closing) throw unavailable();
	return peerStatus(name, observation);
}

function client(name) {
	let sequence = 0;
	let pending;
	const wire = channel(fd(`POSTA_CLOSED_${name.toUpperCase()}_FD`), (reply) => {
		const fields = [
			"id",
			"op",
			"role",
			"status",
			"challengeBound",
			"mutualTlsObserved",
			"authorityObserved",
			"observationSequence",
			"observedAt",
			"validUntil",
			...operationalAttestedClosedEvidenceFields,
			"reconciliationRequired",
			"physicalTableBound",
			"authorityCurrent",
			"authorityHeadVerified",
			"recoveryValidated",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		];
		if (
			!pending ||
			!reply ||
			typeof reply !== "object" ||
			Array.isArray(reply) ||
			Object.keys(reply).sort().join(",") !== fields.sort().join(",") ||
			reply.id !== sequence ||
			reply.op !== pending.op ||
			reply.role !== name ||
			reply.status !== "closed" ||
			[
				"physicalTableBound",
				"authorityCurrent",
				"authorityHeadVerified",
				"recoveryValidated",
				"production",
				"clean",
				"admission",
				"ack",
				"deletePermitted",
				"send",
				"productionReady",
			].some((field) => reply[field] !== false) ||
			operationalAttestedClosedEvidenceFields.some((field) =>
				name === "observer"
					? !/^[0-9a-f]{64}$/.test(reply[field] ?? "")
					: reply[field] !== null,
			)
		)
			throw unavailable();
		const current = pending;
		pending = undefined;
		current.resolve(Object.freeze({ ...reply }));
	});
	wire.closed.then(() => pending?.reject(unavailable()));
	const request = (op) => {
		if (pending || !operations.includes(op)) throw unavailable();
		const id = ++sequence;
		return new Promise((resolve, reject) => {
			pending = { op, resolve, reject };
			wire.send({ id, op });
		});
	};
	return Object.freeze({
		health: () => request("health"),
		async close() {
			try {
				await request("close");
			} finally {
				wire.finish();
			}
		},
		closed: wire.closed,
	});
}

export function loadOperationalAuthorityObservedPeers() {
	role("coordinator");
	return Object.freeze({
		receiver: client("receiver"),
		worker: client("worker"),
		observer: client("observer"),
	});
}

export async function runOperationalAuthorityObservedReceiver() {
	return runPeer("receiver");
}

export async function runOperationalAuthorityObservedWorker() {
	return runPeer("worker");
}

export async function runOperationalAuthorityObservedObserver() {
	role("observer");
	let current = await observeOperationalAuthorityClosed();
	let stopped = false;
	let renewalTimer;
	let expiryTimer;
	let expire;
	const expiration = new Promise((resolve) => {
		expire = resolve;
	});
	const schedule = () => {
		clearTimeout(renewalTimer);
		clearTimeout(expiryTimer);
		const validUntil = Date.parse(current.validUntil);
		if (!Number.isFinite(validUntil) || validUntil <= Date.now())
			return expire();
		expiryTimer = setTimeout(expire, Math.max(1, validUntil - Date.now()));
		renewalTimer = setTimeout(
			async () => {
				if (stopped) return;
				try {
					const next = await observeOperationalAuthorityClosed();
					if (
						next.sequence <= current.sequence ||
						Date.parse(next.observedAt) <= Date.parse(current.observedAt) ||
						Date.parse(next.validUntil) <= Date.now()
					)
						throw unavailable();
					current = next;
					schedule();
				} catch {
					if (!stopped) renewalTimer = setTimeout(schedule, 250);
				}
			},
			Math.max(1, validUntil - Date.now() - 3_500),
		);
	};
	schedule();
	try {
		return await runPeer(
			"observer",
			() => {
				if (Date.parse(current.validUntil) <= Date.now()) throw unavailable();
				return current;
			},
			expiration,
		);
	} finally {
		stopped = true;
		clearTimeout(renewalTimer);
		clearTimeout(expiryTimer);
	}
}
