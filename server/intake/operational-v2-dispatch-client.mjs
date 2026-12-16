// Restricted coordinator-side adapter for the durable V2 dispatcher. The
// production transport is a pre-opened, non-blocking Unix socket descriptor
// whose peer is started by the root-owned coordinator launcher. This module
// never opens a path, database or network socket and owns no durable ledger.
import {
	closeSync,
	fstatSync,
	readFileSync,
	readSync,
	writeSync,
} from "node:fs";
import { capturePlainData } from "../plain-data.mjs";
import {
	OPERATIONAL_V2_AUTHORITY_METHODS,
	buildOperationalV2AuthorityRequest,
	captureOperationalV2AuthorityResponse,
	deriveOperationalV2AuthorityIdentity,
	isOperationalV2AuthorityMutation,
} from "./operational-v2-authority-protocol.mjs";
import {
	assertOperationalV2Bindings,
	claimOperationalV2Bindings,
	invalidateOperationalV2Bindings,
} from "./operational-v2-bindings-capability.mjs";
import { assertOwnerRevisionRpcMethod } from "./owner-revision-rpc-scope.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	new Error("operational v2 dispatch client unavailable");
const channelProtocol = "POSTA_AUTHORITY_V2_DISPATCH_CHANNEL_V1";
const frameProtocol = "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1";
const channelFd = 23;
const maxFrame = 16_384;
const timeoutMs = 35_000;
const methods = new Set(OPERATIONAL_V2_AUTHORITY_METHODS);
const channels = new WeakMap();
const claimedChannels = new WeakSet();
const clientAssertions = new WeakMap();
const clientHandovers = new WeakMap();
const clientCalls = new WeakMap();
let productionChannelLoaded = false;

const falseStatus = Object.freeze({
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

function unknown() {
	return Object.freeze({
		transport: "UNKNOWN",
		remoteState: "UNCERTAIN",
		clean: false,
		admission: false,
		ack: false,
	});
}

function waitTurn(deadline) {
	if (performance.now() >= deadline) return Promise.reject(unavailable());
	return new Promise((resolve) => setTimeout(resolve, 1));
}

async function writeBounded(fd, bytes, deadline, check) {
	let offset = 0;
	while (offset < bytes.length) {
		if (performance.now() >= deadline) throw unavailable();
		check?.();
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
}

async function readBounded(fd, deadline, check) {
	let bytes = Buffer.alloc(0);
	const chunk = Buffer.alloc(4096);
	try {
		while (bytes.length <= 8192) {
			if (performance.now() >= deadline) throw unavailable();
			check?.();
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
			if (newline !== bytes.length - 1 || bytes.length > 8192)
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
		process.env.POSTA_AUTHORITY_V2_CHANNEL !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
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

function channelFromExchange(exchange, close = async () => {}, fixture = false) {
	if (typeof exchange !== "function" || typeof close !== "function")
		throw unavailable();
	const result = Object.freeze({});
	channels.set(result, Object.freeze({ exchange, close, fixture }));
	return result;
}

/** Load the fixed pre-opened coordinator channel. No path or option is accepted. */
export function loadOperationalV2DispatchChannel(...unexpected) {
	if (unexpected.length !== 0 || productionChannelLoaded) throw unavailable();
	productionRole();
	let descriptor;
	try {
		descriptor = fstatSync(channelFd);
		if (!descriptor.isSocket()) throw unavailable();
		const fdinfo = readFileSync(`/proc/self/fdinfo/${channelFd}`, "ascii");
		const flags = /^flags:\s+([0-7]+)$/m.exec(fdinfo);
		if (!flags || (Number.parseInt(flags[1], 8) & 0o4000) === 0)
			throw unavailable();
	} catch {
		throw unavailable();
	}
	productionChannelLoaded = true;
	let closed = false;
	return channelFromExchange(
		async (method, body, check) => {
			if (closed || !methods.has(method)) throw unavailable();
			const frame = Buffer.from(
				`${JSON.stringify({ protocol: frameProtocol, method, body })}\n`,
				"utf8",
			);
			if (frame.length > maxFrame) throw unavailable();
			const deadline = performance.now() + timeoutMs;
			try {
				await writeBounded(channelFd, frame, deadline, check);
				return await readBounded(channelFd, deadline, check);
			} finally {
				frame.fill(0);
			}
		},
		async () => {
			if (closed) return;
			closed = true;
			closeSync(channelFd);
		},
	);
}

/** Test-only channel. It cannot be constructed in the production role. */
export function createOperationalV2DispatchChannelFixture(
	options,
	...unexpected
) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		unexpected.length !== 0
	)
		throw unavailable();
	const input = exact(options, ["exchange"]);
	return channelFromExchange(input.exchange, undefined, true);
}

export async function closeOperationalV2DispatchChannel(
	channel,
	...unexpected
) {
	if (unexpected.length !== 0) throw unavailable();
	const transport = channels.get(channel);
	if (!transport) throw unavailable();
	channels.delete(channel);
	await transport.close();
}

/** Bind the fixed transport to the branded V2 identity derived from the
 * verified handover and witness bindings. The returned object implements the
 * eight authority methods expected by the executor, but never reports a gate.
 */
export function createOperationalV2DispatchClient(options, ...unexpected) {
	if (unexpected.length !== 0) throw unavailable();
	const input = exact(options, ["bindings", "verifiedHandover", "channel"]);
	const transport = channels.get(input.channel);
	if (!transport || claimedChannels.has(input.channel)) throw unavailable();
	const identity = deriveOperationalV2AuthorityIdentity({
		bindings: input.bindings,
		verifiedHandover: input.verifiedHandover,
	});
	claimOperationalV2Bindings(input.bindings);
	claimedChannels.add(input.channel);
	let active;
	let closed = false;
	let busy = false;
	let uncertain = false;
	let channelBroken = false;

	async function call(method, payload, permit) {
		if (closed || channelBroken || busy || !methods.has(method))
			throw unavailable();
		const request = buildOperationalV2AuthorityRequest({
			method,
			identity,
			payload,
		}, permit);
		const body = JSON.stringify(request);
		const check = () => {
			if (closed || channelBroken) throw unavailable();
			assertOperationalV2Bindings(input.bindings);
			if (permit !== undefined &&
				assertOwnerRevisionRpcMethod(permit, request.identity, method, request.payload) !== true) throw unavailable();
		};
		busy = true;
		let finish;
		active = new Promise((resolve) => {
			finish = resolve;
		});
		try {
			let bytes;
			try {
				check();
				if (permit === undefined) {
					bytes = await transport.exchange(method, body);
				} else if (transport.fixture) {
					// A test adapter can run its CAS in this process. The real
					// channel only receives the revalidation callback.
					bytes = await transport.exchange(method, body, check, permit);
				} else {
					bytes = await transport.exchange(method, body, check);
				}
				check();
			} catch {
				uncertain = true;
				channelBroken = true;
				invalidateOperationalV2Bindings(input.bindings);
				await transport.close().catch(() => {});
				return unknown();
			}
			let response;
			try {
				response = captureOperationalV2AuthorityResponse(
					method,
					request,
					body,
					parseStrictJson(Buffer.from(bytes), { maxBytes: 8192, maxDepth: 8 }),
					permit,
				);
			} catch {
				uncertain = true;
				channelBroken = true;
				invalidateOperationalV2Bindings(input.bindings);
				await transport.close().catch(() => {});
				return unknown();
			}
			if (
				isOperationalV2AuthorityMutation(method) ||
				response.result.remoteState === "UNCERTAIN"
			)
				uncertain = true;
			return response.result;
		} finally {
			busy = false;
			finish();
			active = undefined;
		}
	}

	const client = Object.fromEntries(
		OPERATIONAL_V2_AUTHORITY_METHODS.map((method) => [
			method,
			(payload = {}) => call(method, payload),
		]),
	);
	const result = Object.freeze({
		...client,
		status: () =>
			Object.freeze({
				closed,
				busy,
				uncertain,
				channelBroken,
				...falseStatus,
			}),
		async closeAndWait() {
			closed = true;
			invalidateOperationalV2Bindings(input.bindings);
			try {
				await transport.close();
			} finally {
				if (active) await active;
			}
			return Object.freeze({ closed: true, uncertain, ...falseStatus });
		},
	});
	clientAssertions.set(result, (kind) => {
		if (closed || channelBroken) throw unavailable();
		assertOperationalV2Bindings(input.bindings, kind);
		return identity;
	});
	clientHandovers.set(result, input.verifiedHandover);
	clientCalls.set(result, call);
	return result;
}

export async function dispatchOwnerRevisionRpc(client, permit, method, payload) {
	const call = clientCalls.get(client);
	if (!call || permit === undefined) throw unavailable();
	return call(method, payload, permit);
}

export function assertOperationalV2DispatchClient(client, kind) {
	const assertion = clientAssertions.get(client);
	if (!assertion) throw unavailable();
	return assertion(kind);
}

// Signed lineage already verified and bound during client creation. Returning
// it does not turn a historical handover into a current authority observation.
export function inspectOperationalV2DispatchHandover(client, kind) {
	assertOperationalV2DispatchClient(client, kind);
	const handover = clientHandovers.get(client);
	if (!handover) throw unavailable();
	return handover;
}

export const OPERATIONAL_V2_DISPATCH_CHANNEL_PROTOCOL = channelProtocol;
