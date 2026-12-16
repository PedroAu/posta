import {campaignRevisionInspectOperation, campaignRevisionInspectionMaximum, campaignRevisionInspectionTooLarge} from '../campaign-approval-inspection-contract.mjs';
import { createHash } from "node:crypto";
import { closeSync, fstatSync, readSync, writeSync } from "node:fs";
import { capturePlainData } from "../plain-data.mjs";
import { requireSynchronousGuard } from "./guard-result.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const responseMaximum = 4096;
const protocol = "POSTA_DOMAIN_OPERATION_V1";
const partProtocol = "POSTA_REVISION_INSPECTION_PART_V1";
const partSize = 2048;
const responseTimeout = 35000;
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const channels = new WeakMap();
const loaded = new Set();
const unavailable = () => new Error("operational domain channel unavailable");
const delay = () => new Promise((resolve) => setTimeout(resolve, 2));
const canonical = (value) =>
	value && typeof value === "object"
		? Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((key) => [key, canonical(value[key])]),
			)
		: value;
export function encodeOperationalDomainFrame(value, maximum) {
	const bytes = Buffer.from(`${JSON.stringify(canonical(value))}\n`);
	if (bytes.length > maximum) throw unavailable();
	return bytes;
}
export function decodeOperationalDomainFrame(bytes, maximum) {
	const value = parseStrictJson(bytes, { maxBytes: maximum, maxDepth: 5 });
	if (!encodeOperationalDomainFrame(value, maximum).equals(bytes))
		throw unavailable();
	return value;
}
function exact(value, fields) {
	const data = capturePlainData(value, fields);
	if (Object.keys(data).length !== fields.length) throw unavailable();
	return data;
}
function socket(fd) {
	let closed = false;
	let pending = Buffer.alloc(0);
	const close = () => {
		if (!closed) {
			closed = true;
			pending.fill(0);
			closeSync(fd);
		}
	};
	return {
		close,
		async read(maximum, idle = false, deadline = idle ? Infinity : performance.now() + responseTimeout, inspection = false) {
			let bytes = pending;
			pending = Buffer.alloc(0);
			while (!closed && performance.now() < deadline) {
				const newline = bytes.indexOf(10);
				if (newline !== -1) {
					const frame = decodeOperationalDomainFrame(bytes.subarray(0, newline + 1), maximum);
					// A Unix stream can yield several consecutive parts in one read.
					// Only a non-final inspection part permits additional bytes.
					if (newline + 1 < bytes.length) {
						if (!inspection || frame.protocol !== partProtocol || !(frame.index + 1 < frame.total)) throw unavailable();
						pending = bytes.subarray(newline + 1);
					}
					return frame;
				}
				if (bytes.length >= maximum) throw unavailable();
				try {
					const chunk = Buffer.alloc(maximum + 1);
					const count = readSync(fd, chunk, 0, chunk.length, null);
					if (count <= 0) throw unavailable();
					if (idle && !bytes.length) deadline = performance.now() + responseTimeout;
					bytes = Buffer.concat([bytes, chunk.subarray(0, count)]);
				} catch (error) {
					if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code)) throw error;
					await delay();
				}
			}
			throw unavailable();
		},
		async write(value, maximum, end = Infinity, check) {
			const bytes = encodeOperationalDomainFrame(value, maximum);
			const deadline = Math.min(end, performance.now() + 5000);
			let offset = 0;
			try {
				while (!closed && offset < bytes.length && performance.now() < deadline) {
					check?.();
					try {
						const count = writeSync(fd, bytes, offset, bytes.length - offset);
						if (count <= 0) throw unavailable();
						offset += count;
					} catch (error) {
						if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code)) throw error;
					}
					if (offset < bytes.length) await delay();
				}
				if (closed || offset < bytes.length) throw unavailable();
			} finally {
				bytes.fill(0);
			}
		},
	};
}
function load(role) {
	if (
		loaded.has(role) ||
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.POSTA_INTAKE_ROLE !== role ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 1 ||
		process.getuid() <= 0 ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid() ||
		!fstatSync(7).isSocket()
	)
		throw unavailable();
	loaded.add(role);
	const channel = Object.freeze({});
	channels.set(channel, {
		transport: socket(7),
		role,
		sequence: 0,
		busy: false,
		closed: false,
	});
	return channel;
}
export const loadOperationalDomainCoordinatorChannel = () =>
	load("coordinator");
export const loadOperationalDomainApplicationChannel = () =>
	load("application");
export function closeOperationalDomainChannel(channel) {
	const state = channels.get(channel);
	if (!state) throw unavailable();
	if (!state.closed) {
		state.closed = true;
		state.transport.close();
	}
}
// All parts belong to one authorized, immutable read. Keep the channel busy
// until the whole response is transferred, without a second domain request.
async function writeInspection(transport, response) {
	const { inspection } = exact(response.result, ["inspection"]);
	if (typeof inspection !== "string" || !inspection.isWellFormed()) throw unavailable();
	const length = Buffer.byteLength(inspection);
	if (length > campaignRevisionInspectionMaximum) {
		return transport.write({...response, result: {inspection: campaignRevisionInspectionTooLarge}}, responseMaximum);
	}
	if (length <= responseMaximum && Buffer.byteLength(JSON.stringify(response)) + 1 <= responseMaximum) {
		return transport.write(response, responseMaximum);
	}
	const end = performance.now() + responseTimeout;
	const bytes = Buffer.from(inspection);
	const header = {
		protocol: partProtocol, operationId: response.operationId, sequence: response.sequence,
		length, total: Math.ceil(length / partSize), digest: digest(bytes),
	};
	try {
		for (let index = 0; index < header.total; index++) {
			if (performance.now() >= end) throw unavailable();
			const chunk = bytes.toString("base64", index * partSize, (index + 1) * partSize);
			await transport.write({...header, index, chunk}, responseMaximum, end);
		}
	} finally {
		bytes.fill(0);
	}
}

async function readInspection(transport, first, sequence, operationId, end) {
	const {length, total, digest: expected} = first;
	if (!Number.isSafeInteger(length) || length < 1 || length > campaignRevisionInspectionMaximum ||
		total !== Math.ceil(length / partSize) || typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) throw unavailable();
	const bytes = Buffer.alloc(length);
	try {
		for (let index = 0; index < total; index++) {
			const frame = exact(index === 0 ? first : await transport.read(responseMaximum, false, end, true),
				["protocol", "operationId", "sequence", "length", "total", "digest", "index", "chunk"]);
			if (performance.now() >= end || frame.protocol !== partProtocol ||
				frame.operationId !== operationId || frame.sequence !== sequence || frame.index !== index ||
				frame.length !== length || frame.total !== total || frame.digest !== expected ||
				typeof frame.chunk !== "string") throw unavailable();
			const offset = index * partSize;
			const count = Math.min(partSize, length - offset);
			if (bytes.write(frame.chunk, offset, count, "base64") !== count ||
				bytes.toString("base64", offset, offset + count) !== frame.chunk) throw unavailable();
		}
		if (digest(bytes) !== expected) throw unavailable();
		const inspection = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
		return Object.freeze({status: 200, result: {inspection}});
	} finally {
		bytes.fill(0);
	}
}

export async function runOperationalDomainRequestLoop(channel, handle) {
	return runLoop(channel, handle);
}

// Separate opt-in for a pinned read. Check before dispatch, before each
// frame and again on a partial socket write after backpressure.
export async function runGuardedOperationalDomainRequestLoop(channel, handle, guard) {
	if (typeof guard !== "function") throw unavailable();
	const check = () => requireSynchronousGuard(guard(), "operational domain channel unavailable", false);
	return runLoop(channel, handle, check);
}

async function runLoop(channel, handle, check) {
	const state = channels.get(channel);
	if (
		!state ||
		state.role !== "coordinator" ||
		state.busy ||
		state.closed ||
		typeof handle !== "function"
	)
		throw unavailable();
	state.busy = true;
	const output = check ? {
		write(frame, maximum, end) {
			check();
			return state.transport.write(frame, maximum, end, check);
		},
	} : state.transport;
	try {
		while (!state.closed) {
			check?.();
			const request = exact(await state.transport.read(16384, true), [
				"protocol",
				"sequence",
				"operation",
				"operationId",
				"session",
				"payload",
			]);
			if (
				request.protocol !== protocol ||
				!Number.isSafeInteger(request.sequence) ||
				request.sequence !== state.sequence + 1
			)
				throw unavailable();
			check?.();
			state.sequence = request.sequence;
			let result, status;
			try {
				result = await handle({
					operation: request.operation,
					operationId: request.operationId,
					session: request.session,
					payload: request.payload,
				});
				status = 200;
			} catch (error) {
				status = [400, 401, 403, 404, 409].includes(error.status)
					? error.status
					: 503;
				result = { error: "Operação indisponível." };
			}
			const response = {
				protocol,
				sequence: request.sequence,
				operationId: request.operationId,
				status,
				result,
			};
			if (request.operation === campaignRevisionInspectOperation && status === 200) {
				await writeInspection(output, response);
				continue;
			}
			await output.write(response, responseMaximum);
			if (status === 503) throw unavailable();
		}
	} finally {
		closeOperationalDomainChannel(channel);
		state.busy = false;
	}
}

export function createOperationalDomainChannelFixture(input) {
	if (
		process.env.NODE_ENV === "production" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const value = exact(input, ["role", "read", "write", "close"]);
	if (
		!["coordinator", "application"].includes(value.role) ||
		["read", "write", "close"].some((key) => typeof value[key] !== "function")
	)
		throw unavailable();
	const channel = Object.freeze({});
	channels.set(channel, {
		role: value.role,
		transport: value,
		sequence: 0,
		busy: false,
		closed: false,
	});
	return channel;
}
// Use the real FD7 stream transport in isolated Linux fixture processes.
export function loadOperationalDomainSocketFixture(role) {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined ||
		!fstatSync(7).isSocket()
	)
		throw unavailable();
	const transport = socket(7);
	return createOperationalDomainChannelFixture({role, ...transport});
}
export async function requestOperationalDomainOperation(channel, input) {
	const state = channels.get(channel);
	if (!state || state.role !== "application" || state.busy || state.closed)
		throw unavailable();
	const request = exact(input, [
		"operation",
		"operationId",
		"session",
		"payload",
	]);
	state.busy = true;
	try {
		const sequence = ++state.sequence;
		await state.transport.write({ protocol, sequence, ...request }, 16384);
		const inspection = request.operation === campaignRevisionInspectOperation;
		const end = performance.now() + responseTimeout;
		const first = await state.transport.read(responseMaximum, false, end, inspection);
		if (inspection && first.protocol === partProtocol) {
			return await readInspection(state.transport, first, sequence, request.operationId, end);
		}
		const response = exact(first, [
			"protocol",
			"sequence",
			"operationId",
			"status",
			"result",
		]);
		if (
			response.protocol !== protocol ||
			response.sequence !== sequence ||
			response.operationId !== request.operationId ||
			![200, 400, 401, 403, 404, 409, 503].includes(response.status)
		)
			throw unavailable();
		if (response.status === 503) closeOperationalDomainChannel(channel);
		return Object.freeze({ status: response.status, result: response.result });
	} catch {
		closeOperationalDomainChannel(channel);
		throw unavailable();
	} finally {
		state.busy = false;
	}
}
