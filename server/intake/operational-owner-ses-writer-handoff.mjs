// 0.2.1 lote S2. Production port of the policy 11 first-write handoff.
//
// The Node sender holds the SES credential and has no network: it never owns
// a TLS session or an IP socket. It hands ONE serialized request to the
// separate TLS writer over an inherited, connected, nonblocking AF_UNIX
// SOCK_SEQPACKET descriptor. The writer holds the arbitration lock and the
// only outbound socket; the veto is decided there, immediately before its
// single sendmsg (docs/architecture/decisao-transporte-veto-20261216.md).
//
// Unlike the lab seam in operational-owner-ses-first-write.mjs (kept
// byte-identical for the unsupervised release), this port has no fixture gate.
// Its invariants hold in every environment:
// - nothing is written before `authorize()` returns the permit and the fence
//   holds, all synchronously, with no await between the last check and the
//   single write;
// - the handler is single use and burns itself before any check;
// - once a frame may have left (writeSync was invoked), the attempt is
//   UNCERTAIN: it is reported, never resent, and the whole process refuses any
//   later handoff. Reconciliation belongs to the coordinator journal.
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	readFileSync,
	writeSync,
} from "node:fs";

const protocol = "POSTA_OWNER_SES_WRITER_HANDOFF_V1";
const identityKeys = [
	"installationId",
	"generationId",
	"epochId",
	"attemptId",
	"jobId",
];
const requestLine = Buffer.from(
	"POST /v2/email/outbound-emails HTTP/1.1\r\n",
	"ascii",
);
const maximumRequest = 16384;
const ports = new WeakMap();
const unavailable = () => new Error("owner SES first write unavailable");
const uncertainError = () => new Error("owner SES first write uncertain");
// Process-wide latch: after one possible handoff, no other is ever built.
let uncertain = false;

function socketIdentity(fd) {
	const stat = fstatSync(fd, { bigint: true });
	if (!stat.isSocket()) throw unavailable();
	return stat.dev + ":" + stat.ino;
}

// Linux only. The descriptor must be nonblocking and listed in this network
// namespace as a connected (state 03) SOCK_SEQPACKET (type 0005) Unix socket.
// Fails closed everywhere else, including for a pair created in a foreign
// network namespace.
function pinnedSeqpacket(fd) {
	if (process.platform !== "linux" || !Number.isSafeInteger(fd) || fd <= 2)
		throw unavailable();
	const flags = /^flags:\s+([0-7]+)$/m.exec(
		readFileSync("/proc/self/fdinfo/" + fd, "ascii"),
	);
	if (!flags || !(Number.parseInt(flags[1], 8) & constants.O_NONBLOCK))
		throw unavailable();
	const identity = socketIdentity(fd);
	const inode = identity.split(":")[1];
	const listed = readFileSync("/proc/net/unix", "ascii")
		.split("\n")
		.some((line) => {
			const fields = line.trim().split(/\s+/);
			return fields[4] === "0005" && fields[5] === "03" && fields[6] === inode;
		});
	if (!listed) throw unavailable();
	return identity;
}

export function createOwnerSesWriterHandoff({ handoffFd, assertFence } = {}) {
	if (uncertain || typeof assertFence !== "function") throw unavailable();
	let pin;
	try {
		pin = pinnedSeqpacket(handoffFd);
	} catch {
		throw unavailable();
	}
	const port = Object.freeze(Object.create(null));
	ports.set(port, { fd: handoffFd, pin, assertFence, closed: false });
	return port;
}

function close(state) {
	if (state.closed) return;
	state.closed = true;
	try {
		if (socketIdentity(state.fd) === state.pin) closeSync(state.fd);
	} catch {
		/* Already lost. */
	}
}

export function closeOwnerSesWriterHandoff(port) {
	const state = ports.get(port);
	if (state) close(state);
}

function captureIdentity(value) {
	if (!value || typeof value !== "object") throw unavailable();
	const identity = {};
	for (const key of identityKeys) {
		const field = value[key];
		if (typeof field !== "string" || !/^[\x21-\x7e]{1,128}$/.test(field))
			throw unavailable();
		identity[key] = field;
	}
	return identity;
}

function checkRequest(request) {
	if (
		!Buffer.isBuffer(request) ||
		request.length <= requestLine.length ||
		request.length > maximumRequest ||
		!request.subarray(0, requestLine.length).equals(requestLine) ||
		request.indexOf("\r\n\r\n") < 0
	)
		throw unavailable();
}

// `authorize()` must synchronously return the permit identity for this
// attempt or throw. The port is consumed by exactly one writer.
export function createOwnerSesWriterFirstWrite(port, authorize) {
	const state = ports.get(port);
	if (
		uncertain ||
		!state ||
		state.closed ||
		state.owned ||
		typeof authorize !== "function"
	)
		throw unavailable();
	state.owned = true;
	let phase = "ready",
		record;
	return Object.freeze({
		handOff(request, options) {
			if (phase !== "ready" || uncertain) throw unavailable();
			phase = "spent";
			let wire,
				invoked = false;
			try {
				options?.abortSignal?.throwIfAborted();
				checkRequest(request);
				const identity = captureIdentity(authorize());
				const requestSha256 = createHash("sha256")
					.update(request)
					.digest("hex");
				const header = JSON.stringify({ protocol, ...identity, requestSha256 });
				wire = Buffer.concat([Buffer.from(header + "\n", "utf8"), request]);
				if (header.length > 4096) throw unavailable();
				// Last checks, synchronous and immediately before the single write.
				options?.abortSignal?.throwIfAborted();
				if (
					uncertain ||
					state.closed ||
					state.assertFence() !== true ||
					socketIdentity(state.fd) !== state.pin
				) {
					throw unavailable();
				}
				uncertain = true;
				invoked = true;
				record = Object.freeze({
					attemptId: identity.attemptId,
					requestSha256,
				});
				// One frame, once. SOCK_SEQPACKET delivers it whole or not at all, but
				// even an error here leaves the attempt uncertain.
				writeSync(state.fd, wire);
			} catch {
				if (!invoked) throw unavailable();
			} finally {
				wire?.fill(0);
				close(state);
			}
			phase = "uncertain";
			// A handoff is not a write, and a write is never an SES receipt.
			throw uncertainError();
		},
		outcome() {
			return Object.freeze({ phase, ...(record ?? {}) });
		},
		destroy() {
			if (phase === "ready") phase = "spent";
			close(state);
		},
	});
}
