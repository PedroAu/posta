import { closeSync, fstatSync, readSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { capturePlainData } from "../plain-data.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { captureProviderDiagnosticsConfig, providerDiagnosticBinding } from "./provider-diagnostics-contract.mjs";

const protocol = "POSTA_PROVIDER_DIAGNOSTICS_V1";
const channels = new WeakMap(), observations = new WeakMap();
const loaded = new Set();
const unavailable = () => new Error("provider diagnostics channel unavailable");
const delay = () => new Promise((resolve) => setTimeout(resolve, 2));
const canonical = (value) =>
	value && typeof value === "object"
		? Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((key) => [key, canonical(value[key])]),
			)
		: value;
export function encodeProviderDiagnosticsFrame(value, maximum) {
	const bytes = Buffer.from(`${JSON.stringify(canonical(value))}\n`);
	if (bytes.length > maximum) throw unavailable();
	return bytes;
}
export function decodeProviderDiagnosticsFrame(bytes, maximum) {
	const value = parseStrictJson(bytes, { maxBytes: maximum, maxDepth: 5 });
	if (!encodeProviderDiagnosticsFrame(value, maximum).equals(bytes))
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
			let deadline = idle ? Infinity : performance.now() + 65000;
			while (!closed && performance.now() < deadline) {
				try {
					const chunk = Buffer.alloc(maximum + 1);
					const count = readSync(fd, chunk, 0, chunk.length, null);
					if (count <= 0) throw unavailable();
					if (!bytes.length) deadline = performance.now() + 65000;
					bytes = Buffer.concat([bytes, chunk.subarray(0, count)]);
					if (bytes.length > maximum) throw unavailable();
					const newline = bytes.indexOf(10);
					if (newline !== -1) {
						if (newline !== bytes.length - 1) throw unavailable();
						return decodeProviderDiagnosticsFrame(bytes, maximum);
					}
				} catch (error) {
					if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code)) throw error;
				}
				await delay();
			}
			throw unavailable();
		},
		async write(value, maximum) {
			const bytes = encodeProviderDiagnosticsFrame(value, maximum);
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

function install(role, config, transport) {
  const channel = Object.freeze({});
  channels.set(channel, { role, config, transport, sequence: 0, closed: false, busy: false });
  return channel;
}
function load(role, config) {
  if (loaded.has(role) || process.platform !== "linux" || process.env.NODE_ENV !== "production" ||
      process.env.AWS_LAMBDA_FUNCTION_NAME || process.env.POSTA_INTAKE_ROLE !== role ||
      process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
      !/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") || process.argv.length !== 1 ||
      process.getuid() <= 0 || process.getuid() !== process.geteuid() ||
      process.getgid() !== process.getegid() || !fstatSync(8).isSocket()) throw unavailable();
  const captured = captureProviderDiagnosticsConfig(config);
  loaded.add(role);
  return install(role, captured, socket(8));
}
export const loadProviderDiagnosticsCoordinatorChannel = (config) => load("coordinator", config);
export const loadProviderDiagnosticsServiceChannel = (config) => load("provider-diagnostics", config);
export function closeProviderDiagnosticsChannel(channel) {
  const state = channels.get(channel);
  if (!state) throw unavailable();
  if (!state.closed) { state.closed = true; state.transport.close(); }
}
function result(value, config) {
  const testOnly = config.protocol === "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2";
  const data = exact(value, ["configuration", "checkedAt", "ready", "remaining", "maxSendRate", "reason", ...(testOnly ? ["testReady"] : [])]);
  if (testOnly && (typeof data.testReady !== "boolean" || data.ready !== false ||
      (data.testReady && (!config.testEnabled || data.remaining < 1 || data.maxSendRate < 1 || data.reason !== "observed")))) throw unavailable();
  const expected = providerDiagnosticBinding(config);
  const configuration = exact(data.configuration, Object.keys(expected));
  if (Object.keys(expected).some((key) => configuration[key] !== expected[key]) ||
      typeof data.ready !== "boolean" || !Number.isFinite(data.remaining) || data.remaining < 0 ||
      !Number.isFinite(data.maxSendRate) || data.maxSendRate < 0 ||
      !["observed", "provider-not-ready", "provider-unavailable"].includes(data.reason)) throw unavailable();
  if (data.reason === "provider-unavailable") {
    if (data.checkedAt !== null || data.ready || data.remaining !== 0 || data.maxSendRate !== 0) throw unavailable();
  } else if (typeof data.checkedAt !== "string" || !Number.isFinite(Date.parse(data.checkedAt)) ||
      new Date(data.checkedAt).toISOString() !== data.checkedAt ||
      (data.ready && (!config.sendEnabled || data.reason !== "observed" || data.remaining < 1 || data.maxSendRate < 1)) ||
      (!data.ready && !data.testReady && data.reason !== "provider-not-ready")) throw unavailable();
  return Object.freeze({ ...data, configuration: Object.freeze(configuration) });
}
export async function runProviderDiagnosticsRequestLoop(channel, refresh) {
  const state = channels.get(channel);
  if (!state || state.role !== "provider-diagnostics" || state.closed || state.busy || typeof refresh !== "function") throw unavailable();
  state.busy = true;
  try {
    while (!state.closed) {
      const request = exact(await state.transport.read(1024, true), ["protocol", "sequence", "requestId", "operation"]);
      if (request.protocol !== protocol || request.operation !== "refresh" ||
          typeof request.requestId !== "string" || !/^[a-f0-9]{32}$/.test(request.requestId) ||
          !Number.isSafeInteger(request.sequence) || request.sequence !== state.sequence + 1) throw unavailable();
      state.sequence = request.sequence;
      const diagnostic = result(await refresh(), state.config);
      await state.transport.write({ ...request, diagnostic }, 8192);
    }
  } finally { closeProviderDiagnosticsChannel(channel); state.busy = false; }
}
export async function refreshProviderDiagnostics(channel) {
  const state = channels.get(channel);
  if (!state || state.role !== "coordinator" || state.closed || state.busy) throw unavailable();
  state.busy = true;
  try {
    const request = { protocol, sequence: ++state.sequence, requestId: randomBytes(16).toString("hex"), operation: "refresh" };
    const startMono = performance.now(), startWall = Date.now();
    await state.transport.write(request, 1024);
    const response = exact(await state.transport.read(8192), [...Object.keys(request), "diagnostic"]);
    if (Object.keys(request).some((key) => response[key] !== request[key])) throw unavailable();
    const diagnostic = result(response.diagnostic, state.config);
    const endMono = performance.now(), endWall = Date.now();
    const checkedAt = Date.parse(diagnostic.checkedAt);
    if (endMono < startMono || endMono - startMono >= 60000 || endWall < startWall ||
        (diagnostic.checkedAt !== null && (checkedAt < startWall || checkedAt > endWall || endWall - checkedAt >= 60000))) throw unavailable();
    observations.set(diagnostic, { channel, sequence: state.sequence, startMono, endMono, endWall, checkedAt });
    state.lastResult = diagnostic;
    return diagnostic;
  } catch { closeProviderDiagnosticsChannel(channel); throw unavailable(); }
  finally { state.busy = false; }
}
// Only results captured from this live, pinned channel are accepted. Call again
// immediately before the consumer's commit; a clone is never a decision.
export function assertFreshProviderDiagnostics(channel, diagnostic, expectedConfig) {
  return assertDiagnostic(channel, diagnostic, expectedConfig, false);
}
export function assertFreshOwnerTestDiagnostics(channel, diagnostic, expectedConfig) {
  return assertDiagnostic(channel, diagnostic, expectedConfig, true);
}
export function currentOwnerTestDiagnostics(channel, expectedConfig) {
  const state = channels.get(channel);
  if (!state || state.busy || state.role !== 'coordinator' || !state.lastResult) throw unavailable();
  return assertFreshOwnerTestDiagnostics(channel, state.lastResult, expectedConfig);
}
function assertDiagnostic(channel, diagnostic, expectedConfig, ownerTest) {
  const state = channels.get(channel), observed = observations.get(diagnostic);
  const expected = captureProviderDiagnosticsConfig(expectedConfig);
  const configuration = providerDiagnosticBinding(expected);
  const nowMono = performance.now(), nowWall = Date.now();
  if (!state || state.closed || !observed || observed.channel !== channel || observed.sequence !== state.sequence ||
      state.config.protocol !== expected.protocol ||
      (ownerTest ? expected.testEnabled !== true || diagnostic.testReady !== true : !diagnostic.ready) ||
      !Number.isFinite(observed.checkedAt) ||
      nowMono < observed.endMono || nowMono - observed.startMono >= 60000 ||
      nowWall < observed.endWall || nowWall - observed.checkedAt >= 60000 ||
      Object.keys(configuration).some((key) => diagnostic.configuration[key] !== configuration[key])) throw unavailable();
  return diagnostic;
}
export function createProviderDiagnosticsChannelFixture(input) {
  if (process.env.NODE_ENV === "production" || process.env.POSTA_TEST_SLICE !== "1" || process.env.AWS_LAMBDA_FUNCTION_NAME) throw unavailable();
  const data = exact(input, ["role", "config", "read", "write", "close"]);
  if (!["coordinator", "provider-diagnostics"].includes(data.role) ||
      ["read", "write", "close"].some((key) => typeof data[key] !== "function")) throw unavailable();
  return install(data.role, captureProviderDiagnosticsConfig(data.config), data);
}
