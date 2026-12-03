// Restricted coordinator-side transport for signed V2 witness observations.
// The production channel is the fixed, pre-opened non-blocking FD 24. This
// module opens no path or network connection and never verifies or brands the
// returned observation as authority.
import { closeSync, fstatSync, readFileSync, readSync, writeSync } from "node:fs";
import { capturePlainData } from "../plain-data.mjs";
import {
	captureWitnessChannelRequest,
	captureWitnessChannelResponse,
	WITNESS_CHANNEL_MAX_FRAME,
	WITNESS_CHANNEL_PROTOCOL,
} from "./operational-v2-witness-channel-protocol.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational v2 witness channel unavailable");
const channelFd = 24;
const timeoutMs = 35_000;
const maximumId = 18_446_744_073_709_551_615n;
const channels = new WeakMap();
const requestFields = [
	"kind",
	"challenge",
	"operationId",
	"minimumWitnessVersion",
	"expectedRootVersion",
	"expectedBindingDigest",
];
const falseStatus = Object.freeze({
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
	productionReady: false,
});

function exact(value, fields) {
	try {
		const result = capturePlainData(value, fields);
		if (
			Object.keys(result).length !== fields.length ||
			fields.some((field) => !Object.hasOwn(result, field))
		)
			throw unavailable();
		return result;
	} catch {
		throw unavailable();
	}
}

function waitTurn(deadline) {
	if (performance.now() >= deadline) return Promise.reject(unavailable());
	return new Promise((resolve) => setTimeout(resolve, 1));
}

async function writeBounded(fd, bytes, deadline) {
	let offset = 0;
	while (offset < bytes.length) {
		if (performance.now() >= deadline) throw unavailable();
		try {
			const count = writeSync(fd, bytes, offset, bytes.length - offset);
			if (!Number.isSafeInteger(count) || count <= 0) throw unavailable();
			offset += count;
		} catch (error) {
			if (error?.code !== "EAGAIN" && error?.code !== "EWOULDBLOCK")
				throw unavailable();
			await waitTurn(deadline);
		}
	}
	if (performance.now() >= deadline) throw unavailable();
}

async function readBounded(fd, deadline) {
	let bytes = Buffer.alloc(0);
	const chunk = Buffer.alloc(4096);
	try {
		while (bytes.length <= WITNESS_CHANNEL_MAX_FRAME) {
			if (performance.now() >= deadline) throw unavailable();
			let count;
			try {
				count = readSync(fd, chunk, 0, chunk.length, null);
			} catch (error) {
				if (error?.code !== "EAGAIN" && error?.code !== "EWOULDBLOCK")
					throw unavailable();
				await waitTurn(deadline);
				continue;
			}
			if (count === 0) throw unavailable();
			bytes = Buffer.concat([bytes, chunk.subarray(0, count)]);
			const newline = bytes.indexOf(10);
			if (newline < 0) continue;
			if (
				newline !== bytes.length - 1 ||
				bytes.length > WITNESS_CHANNEL_MAX_FRAME
			)
				throw unavailable();
			if (performance.now() >= deadline) throw unavailable();
			return bytes.subarray(0, newline);
		}
		throw unavailable();
	} finally {
		chunk.fill(0);
	}
}

function productionRole() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.POSTA_WITNESS_OBSERVE_FD !== String(channelFd) ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.POSTA_TEST_SLICE !== undefined ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 1 ||
		![
			process.getuid?.(),
			process.geteuid?.(),
			process.getgid?.(),
			process.getegid?.(),
		].every((value) => Number.isSafeInteger(value) && value > 0) ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid()
	)
		throw unavailable();
}

function channelFromTransport(exchange, close = async () => {}) {
	if (typeof exchange !== "function" || typeof close !== "function")
		throw unavailable();
	const channel = Object.freeze({});
	channels.set(channel, {
		exchange,
		close,
		transportClosed: false,
		closed: false,
		busy: false,
		uncertain: false,
		channelBroken: false,
		nextId: 1n,
		challenges: new Set(),
		active: undefined,
	});
	return channel;
}

async function closeTransport(state) {
	if (state.transportClosed) return;
	state.transportClosed = true;
	await state.close();
}

async function exchangeBeforeDeadline(state, request, deadline) {
	let timer;
	try {
		return await Promise.race([
			Promise.resolve(state.exchange(request, deadline)),
			new Promise((_, reject) => {
				const remaining = Math.max(0, deadline - performance.now());
				timer = setTimeout(() => reject(unavailable()), remaining);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer !== undefined) clearTimeout(timer);
	}
}

/** Load the fixed coordinator witness channel. No option or path is accepted. */
export function loadOperationalV2WitnessChannel(...unexpected) {
	if (unexpected.length !== 0) throw unavailable();
	productionRole();
	try {
		if (!fstatSync(channelFd).isSocket()) throw unavailable();
		const fdinfo = readFileSync(`/proc/self/fdinfo/${channelFd}`, "ascii");
		const flags = /^flags:\s+([0-7]+)$/m.exec(fdinfo);
		if (!flags || (Number.parseInt(flags[1], 8) & 0o4000) === 0)
			throw unavailable();
	} catch {
		throw unavailable();
	}
	let descriptorClosed = false;
	return channelFromTransport(
		async (request, deadline) => {
			const frame = Buffer.from(`${JSON.stringify(request)}\n`, "utf8");
			if (frame.length > WITNESS_CHANNEL_MAX_FRAME) throw unavailable();
			try {
				await writeBounded(channelFd, frame, deadline);
				return await readBounded(channelFd, deadline);
			} finally {
				frame.fill(0);
			}
		},
		async () => {
			if (!descriptorClosed) closeSync(channelFd);
			descriptorClosed = true;
		},
	);
}

/** Test-only transport. It cannot be created by a production process. */
export function createOperationalV2WitnessChannelFixture(options, ...unexpected) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		unexpected.length !== 0
	)
		throw unavailable();
	let input;
	try {
		input = capturePlainData(options, ["exchange", "close"]);
	} catch {
		throw unavailable();
	}
	const keys = Object.keys(input);
	if (
		!keys.includes("exchange") ||
		keys.some((key) => !["exchange", "close"].includes(key)) ||
		typeof input.exchange !== "function" ||
		(input.close !== undefined && typeof input.close !== "function")
	)
		throw unavailable();
	return channelFromTransport(input.exchange, input.close);
}

function stateFor(channel) {
	const state = channels.get(channel);
	if (!state) throw unavailable();
	return state;
}

/** Exchange one read-only observation request. The returned signed envelope is
 * still unverified data and cannot satisfy any witness or authority brand.
 */
export async function observeOperationalV2WitnessChannel(
	channel,
	rawRequest,
	...unexpected
) {
	if (unexpected.length !== 0) throw unavailable();
	const state = stateFor(channel);
	if (state.closed || state.channelBroken || state.busy) throw unavailable();
	let finish;
	state.active = new Promise((resolve) => {
		finish = resolve;
	});
	state.busy = true;
	const deadline = performance.now() + timeoutMs;
	try {
		const input = exact(rawRequest, requestFields);
		if (state.nextId > maximumId) throw unavailable();
		const request = captureWitnessChannelRequest({
			protocol: WITNESS_CHANNEL_PROTOCOL,
			id: String(state.nextId),
			op: "observe",
			...input,
		});
		state.nextId += 1n;
		if (state.challenges.has(request.challenge)) throw unavailable();
		state.challenges.add(request.challenge);
		const responseBytes = await exchangeBeforeDeadline(state, request, deadline);
		if (
			state.closed ||
			performance.now() >= deadline ||
			!Buffer.isBuffer(responseBytes) ||
			responseBytes.length < 1 ||
			responseBytes.length > WITNESS_CHANNEL_MAX_FRAME
		)
			throw unavailable();
		const rawResponse = parseStrictJson(responseBytes, {
			maxBytes: WITNESS_CHANNEL_MAX_FRAME,
			maxDepth: 32,
		});
		const response = captureWitnessChannelResponse(rawResponse, request);
		return response.signedObservation;
	} catch {
		state.uncertain = true;
		state.channelBroken = true;
		await closeTransport(state).catch(() => {});
		throw unavailable();
	} finally {
		state.busy = false;
		finish();
		state.active = undefined;
	}
}

export function operationalV2WitnessChannelStatus(channel, ...unexpected) {
	if (unexpected.length !== 0) throw unavailable();
	const state = stateFor(channel);
	return Object.freeze({
		closed: state.closed,
		busy: state.busy,
		uncertain: state.uncertain,
		channelBroken: state.channelBroken,
		...falseStatus,
	});
}

export async function closeOperationalV2WitnessChannel(
	channel,
	...unexpected
) {
	if (unexpected.length !== 0) throw unavailable();
	const state = stateFor(channel);
	state.closed = true;
	await closeTransport(state).catch(() => {});
	if (state.active) await state.active;
	return operationalV2WitnessChannelStatus(channel);
}

export const OPERATIONAL_V2_WITNESS_CHANNEL_FD = channelFd;
