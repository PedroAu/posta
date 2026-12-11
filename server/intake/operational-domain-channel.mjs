import {campaignRevisionInspectOperation, campaignRevisionInspectionTooLarge} from '../campaign-approval-inspection-contract.mjs';
import { closeSync, fstatSync, readSync, writeSync } from "node:fs";
import { capturePlainData } from "../plain-data.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const responseMaximum = 4096;
const protocol = "POSTA_DOMAIN_OPERATION_V1";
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
	const close = () => {
		if (!closed) {
			closed = true;
			closeSync(fd);
		}
	};
	return {
		close,
		async read(maximum, idle = false) {
			let bytes = Buffer.alloc(0);
			let deadline = idle ? Infinity : performance.now() + 35000;
			while (!closed && performance.now() < deadline) {
				try {
					const chunk = Buffer.alloc(maximum + 1);
					const count = readSync(fd, chunk, 0, chunk.length, null);
					if (count <= 0) throw unavailable();
					if (!bytes.length) deadline = performance.now() + 35000;
					bytes = Buffer.concat([bytes, chunk.subarray(0, count)]);
					if (bytes.length > maximum) throw unavailable();
					const newline = bytes.indexOf(10);
					if (newline !== -1) {
						if (newline !== bytes.length - 1) throw unavailable();
						return decodeOperationalDomainFrame(bytes, maximum);
					}
				} catch (error) {
					if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code)) throw error;
				}
				await delay();
			}
			throw unavailable();
		},
		async write(value, maximum) {
			const bytes = encodeOperationalDomainFrame(value, maximum);
			const deadline = performance.now() + 5000;
			let offset = 0;
			while (!closed && offset < bytes.length && performance.now() < deadline) {
				try {
					const count = writeSync(fd, bytes, offset, bytes.length - offset);
					if (count <= 0) throw unavailable();
					offset += count;
				} catch (error) {
					if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code)) throw error;
				}
				if (offset < bytes.length) await delay();
			}
			bytes.fill(0);
			if (closed || offset < bytes.length) throw unavailable();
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
export async function runOperationalDomainRequestLoop(channel, handle) {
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
	try {
		while (!state.closed) {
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
				// Budget the actual envelope, including the escaped JSON text,
				// correlation fields and newline. A large revision is retryable.
				try {
					encodeOperationalDomainFrame(response, responseMaximum).fill(0);
				} catch {
					response.result = {inspection: campaignRevisionInspectionTooLarge};
				}
			}
			await state.transport.write(response, responseMaximum);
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
		const response = exact(await state.transport.read(responseMaximum), [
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
