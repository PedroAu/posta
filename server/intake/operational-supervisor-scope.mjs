import {campaignRevisionFixtureKind, campaignRevisionFixtureEnabled} from './operational-campaign-revision-fixture.mjs';
import { randomBytes } from "node:crypto";
import {
	closeSync,
	fstatSync,
	readFileSync,
	readSync,
	writeSync,
} from "node:fs";
import { parseStrictJson } from "./strict-json.mjs";
import { capturePlainData } from "../plain-data.mjs";
import {
	assertOperationalMainCoordinatorContext,
	assertOperationalConsentDecision,
} from "./operational-main-coordinator-context-engine.mjs";

const protocol = "POSTA_SUPERVISOR_OPERATION_SCOPE_V1";
const ownerTestKinds = new Set(["owner-test-prepare", "owner-test-finish"]);
const kinds = new Set([
	...ownerTestKinds,
	"consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume",
	"reconcile-committed",
	"reconcile-uncommitted",
	"recovery-barrier",
]);
const sessions = new WeakMap();
const scopes = new WeakMap();
const clockSamples = new WeakMap();
const unavailable = () => new Error("supervisor operation scope unavailable");
let loaded = false;
const identityFields = [
	"localGeneration",
	"bootId",
	"supervisorInvocationId",
	"coordinatorInvocationId",
	"releaseSha256",
	"installationId",
	"generationId",
	"epochId",
	"storeId",
	"mainDev",
	"mainIno",
];
const sameMain = [
	"installationId",
	"generationId",
	"epochId",
	"storeId",
	"mainDev",
	"mainIno",
];
function exact(value, fields) {
	const result = capturePlainData(value, fields);
	if (Object.keys(result).length !== fields.length) throw unavailable();
	return result;
}
function canonical(value) {
	if (value && typeof value === "object")
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, canonical(value[key])]),
		);
	return value;
}
function frame(value) {
	return JSON.stringify(canonical(value)) + "\n";
}
function captureFrame(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length > 4096 || bytes.length < 2)
		throw unavailable();
	const value = parseStrictJson(bytes, { maxBytes: 4096, maxDepth: 4 });
	if (frame(value) !== bytes.toString("utf8")) throw unavailable();
	return value;
}
function issueSession(transport, invocationId, bootId, fixture = false) {
	const session = Object.freeze({});
	sessions.set(session, {
		transport,
		fixture,
		invocationId,
		bootId,
		active: null,
		busy: false,
		closed: false,
		mode: null,
	});
	return session;
}
function invalidate(state) {
	state.closed = true;
	if (state.active) scopes.get(state.active).active = false;
	state.transport.close();
}
function socketTransport(fd) {
	let closed = false;
	const close = () => {
		if (!closed) {
			closed = true;
			closeSync(fd);
		}
	};
	const poll = () => {
		if (closed) throw unavailable();
		const bytes = Buffer.alloc(4097);
		try {
			readSync(fd, bytes, 0, bytes.length, null);
			throw unavailable();
		} catch (error) {
			if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code)) throw unavailable();
		}
	};
	const exchange = async (request) => {
		const outgoing = Buffer.from(frame(request));
		if (outgoing.length > 4096 || closed) throw unavailable();
		const deadline = performance.now() + 35000;
		let offset = 0;
		let received = Buffer.alloc(0);
		while (performance.now() < deadline && !closed) {
			try {
				if (offset < outgoing.length) {
					const count = writeSync(
						fd,
						outgoing,
						offset,
						outgoing.length - offset,
					);
					if (count <= 0) throw unavailable();
					offset += count;
				} else {
					const bytes = Buffer.alloc(4097);
					const count = readSync(fd, bytes, 0, bytes.length, null);
					if (count <= 0) throw unavailable();
					received = Buffer.concat([received, bytes.subarray(0, count)]);
					if (received.length > 4096) throw unavailable();
					const newline = received.indexOf(10);
					if (newline !== -1) {
						if (newline !== received.length - 1) throw unavailable();
						return received;
					}
				}
			} catch (error) {
				if (!["EAGAIN", "EWOULDBLOCK"].includes(error.code))
					throw unavailable();
			}
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		throw unavailable();
	};
	return { close, poll, exchange };
}
export function loadOperationalSupervisorSession(...unexpected) {
	if (
		unexpected.length ||
		loaded ||
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.POSTA_TEST_SLICE !== undefined ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		process.argv.length !== 1 ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.getuid() <= 0 ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid()
	)
		throw unavailable();
	const stat = fstatSync(6);
	const flags = /^flags:\s+([0-7]+)$/m.exec(
		readFileSync("/proc/self/fdinfo/6", "ascii"),
	);
	if (!stat.isSocket() || !flags || !(Number.parseInt(flags[1], 8) & 0o4000))
		throw unavailable();
	const bootId = readFileSync(
		"/proc/sys/kernel/random/boot_id",
		"ascii",
	).trim();
	loaded = true;
	return issueSession(socketTransport(6), process.env.INVOCATION_ID, bootId);
}
export function createOperationalSupervisorSessionFixture(options) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const input = exact(options, [
		"exchange",
		"poll",
		"close",
		"invocationId",
		"bootId",
	]);
	if (
		![input.exchange, input.poll, input.close].every(
			(value) => typeof value === "function",
		)
	)
		throw unavailable();
	return issueSession(input, input.invocationId, input.bootId, true);
}
export async function beginOperationalSupervisorScope(
	session,
	context,
	operationKind,
	decision,
) {
	await resolveOperationalSupervisorMode(session, context);
	const state = sessions.get(session);
	const revisionFixture = operationKind === campaignRevisionFixtureKind && state?.fixture && campaignRevisionFixtureEnabled();
	if (!state || state.closed || state.busy || state.active || (!kinds.has(operationKind) && !revisionFixture)) {
		throw unavailable();
	}
	if ((revisionFixture || ownerTestKinds.has(operationKind)) && (state.mode.mode !== "normal" || !decision))
		throw unavailable();
	if (state.mode.mode === "recovery" && ["consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume"].includes(operationKind))
		throw unavailable();
	const main = assertOperationalMainCoordinatorContext(context);
	const timed = ["schedule-stage", "schedule-publish", "queue-resume"].includes(operationKind);
	if (timed && (!decision || !state.mode.providerDiagnosticsConfigured)) throw unavailable();
	const started = process.hrtime.bigint();
	const request = {
		protocol,
		op: "begin",
		requestId: randomBytes(16).toString("hex"),
		operationId:
			decision === undefined
				? randomBytes(32).toString("hex")
				: assertOperationalConsentDecision(context, decision, operationKind)
						.operationId,
		operationKind,
	};
	state.busy = true;
	try {
		state.transport.poll();
		const grant = exact(captureFrame(await state.transport.exchange(request)), [
			"protocol",
			"op",
			"requestId",
			"operationId",
			"operationKind",
			"scopeId",
			"identity",
            ...(timed ? ["clock"] : []),
		]);
        const ended = process.hrtime.bigint();
        const clock = timed ? captureTrustedClock(grant.clock, state.bootId) : null;
		const identity = exact(grant.identity, identityFields);
		const current = assertOperationalMainCoordinatorContext(context);
		if (
			state.closed ||
			identityFields.some(
				(key) => identity[key] !== state.mode.identity[key],
			) ||
			Object.keys(request).some((key) => grant[key] !== request[key]) ||
			!/^[a-f0-9]{64}$/.test(grant.scopeId) ||
			identity.coordinatorInvocationId !== state.invocationId ||
			identity.bootId !== state.bootId ||
			!/^[a-f0-9]{32}$/.test(identity.supervisorInvocationId) ||
			!/^[a-f0-9]{64}$/.test(identity.releaseSha256) ||
			typeof identity.localGeneration !== "string" ||
			identity.localGeneration.length < 1 ||
			identity.localGeneration.length > 128 ||
			sameMain.some(
				(key) => identity[key] !== main[key] || current[key] !== main[key],
			)
		)
			throw unavailable();
		state.transport.poll();
		const scope = Object.freeze({});
		scopes.set(scope, {
			session: state,
			context,
			operationKind,
			operationId: request.operationId,
			scopeId: grant.scopeId,
			identity: Object.freeze(identity),
			active: true,
            decision, clock, started, ended,
		});
		state.active = scope;
		return scope;
	} catch {
		invalidate(state);
		throw unavailable();
	} finally {
		state.busy = false;
	}
}

// Synchronous revalidation for read-only operations after asynchronous work.
// The resolved mode is not a lasting capability: every use must still belong
// to this original session/context and observe a live FD6 transport.
export function assertOperationalSupervisorSession(session, context, expectedMode = "normal") {
 const state=sessions.get(session);
 try {
  if(!state||state.closed||state.busy||state.active||!["normal","recovery"].includes(expectedMode)||!state.mode||state.mode.context!==context||state.mode.mode!==expectedMode)throw unavailable();
  const main=assertOperationalMainCoordinatorContext(context),identity=state.mode.identity;
  if(identity.bootId!==state.bootId||identity.coordinatorInvocationId!==state.invocationId||sameMain.some(name=>identity[name]!==main[name]))throw unavailable();
  if(state.transport.poll()!==undefined||state.closed)throw unavailable();
  const current=assertOperationalMainCoordinatorContext(context);
  if(sameMain.some(name=>identity[name]!==current[name]))throw unavailable();
  if(state.transport.poll()!==undefined||state.closed)throw unavailable();
  return true;
 } catch {
  if(state&&!state.closed)invalidate(state);
  throw unavailable();
 }
}
// Bind both owner-test records to the live coordinator, never to request data.
export function operationalOwnerTestIdentity(session, context) {
	assertOperationalSupervisorSession(session, context);
	const { bootId, coordinatorInvocationId, localGeneration } = sessions.get(session).mode.identity;
	return Object.freeze({ bootId, coordinatorInvocationId, localGeneration });
}

// Only the original, currently valid FD6 session may provide certificate binding.
// This is not transport provenance; the dedicated FD33 loader also pins its FD.
export function operationalSupervisorCertificateSession(session, context) {
 assertOperationalSupervisorSession(session, context);
 const state=sessions.get(session);
 if(state.mode.certificateConfigured!==true)throw unavailable();
 const identity=state.mode.identity;
 return Object.freeze({localGeneration:identity.localGeneration,bootId:identity.bootId,
  supervisorInvocationId:identity.supervisorInvocationId});
}

export async function resolveOperationalSupervisorMode(session, context) {
	const state = sessions.get(session);
	if (!state || state.closed || state.busy || state.active) throw unavailable();
	const main = assertOperationalMainCoordinatorContext(context);
	if (state.mode) {
		if (state.mode.context !== context) throw unavailable();
		state.transport.poll();
		return Object.freeze({
			mode: state.mode.mode,
			recoveryRequestSha256: state.mode.recoveryRequestSha256,
            providerDiagnosticsConfigured: state.mode.providerDiagnosticsConfigured,
            ...(state.mode.ingressConfigured === undefined ? {} : {ingressConfigured:state.mode.ingressConfigured}),
            ...(state.mode.certificateConfigured === undefined ? {} : {certificateConfigured:state.mode.certificateConfigured}),
		});
	}
	state.busy = true;
	const request = {
		protocol,
		op: "mode",
		phase: "runtime",
		requestId: randomBytes(16).toString("hex"),
	};
	try {
		state.transport.poll();
		const received = captureFrame(await state.transport.exchange(request));
        const certificate = received.protocol === "POSTA_SUPERVISOR_OPERATION_SCOPE_V4";
        const ingress = certificate || received.protocol === "POSTA_SUPERVISOR_OPERATION_SCOPE_V3";
        const modern = ingress || received.protocol === "POSTA_SUPERVISOR_OPERATION_SCOPE_V2";
        const response = exact(received, [...Object.keys(request), "mode", "recoveryRequestSha256", "identity",
            ...(modern ? ["providerDiagnosticsConfigured"] : []), ...(ingress ? ["ingressConfigured"] : []), ...(certificate ? ["certificateConfigured"] : [])]);
        const diagnosticsConfigured = modern ? response.providerDiagnosticsConfigured : false;
		const identity = exact(response.identity, identityFields);
		const current = assertOperationalMainCoordinatorContext(context);
		if (
			state.closed ||
			Object.keys(request).some((key) => key !== "protocol" && request[key] !== response[key]) ||
            response.protocol !== (certificate ? "POSTA_SUPERVISOR_OPERATION_SCOPE_V4" : ingress ? "POSTA_SUPERVISOR_OPERATION_SCOPE_V3" : modern ? "POSTA_SUPERVISOR_OPERATION_SCOPE_V2" : protocol) ||
			!["normal", "recovery"].includes(response.mode) ||
            (modern && (typeof diagnosticsConfigured !== "boolean" || diagnosticsConfigured !== (response.mode === "normal"))) ||
            (ingress && (typeof response.ingressConfigured !== "boolean" || response.ingressConfigured !== (response.mode === "normal"))) ||
            (certificate && (typeof response.certificateConfigured !== "boolean" || response.certificateConfigured !== (response.mode === "normal"))) ||
			(response.mode === "normal"
				? response.recoveryRequestSha256 !== null
				: typeof response.recoveryRequestSha256 !== "string" ||
					!/^[a-f0-9]{64}$/.test(response.recoveryRequestSha256)) ||
			identity.bootId !== state.bootId ||
			identity.coordinatorInvocationId !== state.invocationId ||
			!/^[a-f0-9]{32}$/.test(identity.supervisorInvocationId) ||
			!/^[a-f0-9]{64}$/.test(identity.releaseSha256) ||
			typeof identity.localGeneration !== "string" ||
			identity.localGeneration.length < 1 ||
			identity.localGeneration.length > 128 ||
			sameMain.some(
				(key) => identity[key] !== main[key] || current[key] !== main[key],
			)
		)
			throw unavailable();
		state.transport.poll();
		state.mode = Object.freeze({
			context,
			mode: response.mode,
			recoveryRequestSha256: response.recoveryRequestSha256,
            providerDiagnosticsConfigured: diagnosticsConfigured,
            ...(ingress ? {ingressConfigured:response.ingressConfigured} : {}),
            ...(certificate ? {certificateConfigured:response.certificateConfigured} : {}),
			identity: Object.freeze(identity),
		});
		return Object.freeze({
			mode: response.mode,
			recoveryRequestSha256: response.recoveryRequestSha256,
            providerDiagnosticsConfigured: diagnosticsConfigured,
            ...(ingress ? {ingressConfigured:response.ingressConfigured} : {}),
            ...(certificate ? {certificateConfigured:response.certificateConfigured} : {}),
		});
	} catch {
		invalidate(state);
		throw unavailable();
	} finally {
		state.busy = false;
	}
}
function captureTrustedClock(input, bootId) {
      const data = exact(input, ["source", "bootId", "kernelState", "kernelStatus", "realtimeNs", "monotonicNs", "maxErrorNs", "lowerNs", "upperNs"]);
      const numeric = ["realtimeNs", "monotonicNs", "maxErrorNs", "lowerNs", "upperNs"];
      if (data.source !== "linux-adjtimex" || data.bootId !== bootId ||
          !Number.isInteger(data.kernelState) || data.kernelState < 0 || data.kernelState > 4 ||
          !Number.isSafeInteger(data.kernelStatus) || data.kernelStatus < 0 || data.kernelStatus > 0x7fffffff ||
          (data.kernelStatus & (0x40 | 0x1000)) ||
          numeric.some((key) => typeof data[key] !== "string" || !/^(0|[1-9][0-9]{0,24})$/.test(data[key]))) throw unavailable();
      const real = BigInt(data.realtimeNs), error = BigInt(data.maxErrorNs);
      if (BigInt(data.lowerNs) <= 0n || BigInt(data.lowerNs) !== real - error || BigInt(data.upperNs) !== real + error) throw unavailable();
      return Object.freeze(data);
}
export async function sampleOperationalSupervisorClock(session, context) {
  const mode = await resolveOperationalSupervisorMode(session, context);
  const state = sessions.get(session);
  if (mode.mode !== "normal" || !state || state.closed || state.busy || state.active) throw unavailable();
  state.busy = true;
  state.clockVersion = (state.clockVersion ?? 0) + 1;
  try {
    const request = { protocol, op: "clock", requestId: randomBytes(16).toString("hex") };
    state.transport.poll();
    const start = process.hrtime.bigint();
    const response = exact(captureFrame(await state.transport.exchange(request)),
      [...Object.keys(request), "identity", "available", "clock"]);
    const end = process.hrtime.bigint();
    const identity = exact(response.identity, identityFields);
    const main = assertOperationalMainCoordinatorContext(context);
    if (state.closed || end < start || end - start >= 60000000000n ||
        Object.keys(request).some((key) => request[key] !== response[key]) ||
        identityFields.some((key) => identity[key] !== state.mode.identity[key]) ||
        sameMain.some((key) => main[key] !== identity[key]) || typeof response.available !== "boolean") throw unavailable();
    let clock = null;
    if (response.available) {
      clock = captureTrustedClock(response.clock, state.bootId);
    } else if (response.clock !== null) throw unavailable();
    state.transport.poll();
    const sample = Object.freeze({ available: response.available, clock });
    clockSamples.set(sample, { state, context, start, end, version: state.clockVersion });
    return sample;
  } catch { invalidate(state); throw unavailable(); }
  finally { state.busy = false; }
}

// Derive a conservative interval at consumption time. No local Date.now value
// is promoted into a trusted clock, and a cloned record cannot authorize work.
export function operationalRevisionFixtureClockBounds(session, context, sample) {
  if (!campaignRevisionFixtureEnabled() || !sessions.get(session)?.fixture) throw unavailable();
  return trustedClockBounds(session, context, sample);
}

function trustedClockBounds(session, context, sample) {
  const state = sessions.get(session), observed = clockSamples.get(sample);
  if (!state || state.closed || state.busy || !observed || observed.state !== state || observed.context !== context ||
      observed.version !== state.clockVersion || !sample.available) throw unavailable();
  assertOperationalMainCoordinatorContext(context);
  state.transport.poll();
  const now = process.hrtime.bigint();
  if (now < observed.end || now - observed.start >= 60000000000n) throw unavailable();
  return {
    lower: BigInt(sample.clock.lowerNs) + now - observed.end,
    upper: BigInt(sample.clock.upperNs) + now - observed.start,
  };
}

export function assertOperationalSupervisorClock(session, context, sample, window) {
  const {startsAt, endsAt} = exact(window, ["startsAt", "endsAt"]);
  const low = Date.parse(startsAt), high = Date.parse(endsAt);
  if (typeof startsAt !== "string" || typeof endsAt !== "string" ||
      !Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low >= high) throw unavailable();
  const {lower, upper} = trustedClockBounds(session, context, sample);
  if (lower < BigInt(low) * 1000000n || upper >= BigInt(high) * 1000000n) throw unavailable();
  return Object.freeze({ lowerNs: String(lower), upperNs: String(upper) });
}

export function assertOperationalSupervisorScope(
	scope,
	context,
	operationKind,
) {
	const value = scopes.get(scope);
	if (
		!value ||
		!value.active ||
		value.context !== context ||
		(operationKind !== undefined && value.operationKind !== operationKind) ||
		value.session.closed ||
		value.session.active !== scope
	)
		throw unavailable();
	try {
		value.session.transport.poll();
		const main = assertOperationalMainCoordinatorContext(context);
		if (sameMain.some((key) => value.identity[key] !== main[key]))
			throw unavailable();
		if (ownerTestKinds.has(value.operationKind) &&
			assertOperationalConsentDecision(context, value.decision, value.operationKind).operationId !== value.operationId)
			throw unavailable();
        if (value.clock) {
          const window = assertOperationalConsentDecision(context, value.decision, value.operationKind).window;
          const low = Date.parse(window?.startsAt), high = Date.parse(window?.endsAt);
          const before = process.hrtime.bigint(), wallMs=Date.now(), now=process.hrtime.bigint();
          const lower=BigInt(value.clock.lowerNs)+before-value.ended;
          const upper=BigInt(value.clock.upperNs)+now-value.started;
          if (!Number.isSafeInteger(wallMs) || !Number.isSafeInteger(low) || !Number.isSafeInteger(high) || low >= high || before < value.ended || now<before || now-value.started >= 60000000000n ||
              lower < BigInt(low)*1000000n || upper >= BigInt(high)*1000000n ||
              // Date.now is only a veto. Its documented millisecond resolution
              // supplies the rounding interval, never clock synchronization.
              upper < BigInt(wallMs)*1000000n || lower >= (BigInt(wallMs)+1n)*1000000n) throw unavailable();
        }
	} catch {
		invalidate(value.session);
		throw unavailable();
	}
	return Object.freeze({
		operationId: value.operationId,
		operationKind: value.operationKind,
	});
}
export async function endOperationalSupervisorScope(scope, context) {
	assertOperationalSupervisorScope(scope, context);
	const value = scopes.get(scope),
		state = value.session;
	const request = {
		protocol,
		op: "end",
		requestId: randomBytes(16).toString("hex"),
		scopeId: value.scopeId,
		operationId: value.operationId,
	};
	value.active = false;
	state.busy = true;
	try {
		const result = exact(
			captureFrame(await state.transport.exchange(request)),
			[...Object.keys(request), "ended"],
		);
		if (
			state.closed ||
			result.ended !== true ||
			Object.keys(request).some((key) => result[key] !== request[key])
		)
			throw unavailable();
		assertOperationalMainCoordinatorContext(context);
		state.transport.poll();
		state.active = null;
	} catch {
		invalidate(state);
		throw unavailable();
	} finally {
		state.busy = false;
	}
}
export function closeOperationalSupervisorSession(session) {
	const state = sessions.get(session);
	if (!state) throw unavailable();
	invalidate(state);
}
