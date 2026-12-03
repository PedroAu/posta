// Provenance engine for the operational ordered checkpoint. Fixture issuance
// remains test-only; runtime issuance is bound to the fixed coordinator unit,
// credential directory and spool path and never accepts those from callers.
import { DatabaseSync } from "node:sqlite";
import { types as utilTypes } from "node:util";
import { capturePlainData } from "../plain-data.mjs";

const unavailable = () => new Error("checkpoint unavailable");
const runtimeUnit = "posta-intake-coordinator.service";
const runtimeCredentialDirectory = `/run/credentials/${runtimeUnit}`;
const runtimeSpoolPath = "/var/lib/posta-intake-coordinator/spool.sqlite";
const id = /^[A-Za-z0-9._-]{1,128}$/;
const fields = Object.freeze([
	"db",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"integrityKey",
	"assertFence",
	"maxRows",
	"maxBytes",
]);
const contexts = new WeakMap();
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedArrayLength = Object.getOwnPropertyDescriptor(
	typedArrayPrototype,
	"length",
).get;
const typedArrayValues = Uint8Array.prototype.values;

function assertFixtureEnvironment() {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
}

function assertRuntimeEnvironment() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== runtimeCredentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 1
	)
		throw unavailable();
}

function copyKey(value) {
	let copy;
	try {
		if (!utilTypes.isUint8Array(value) || typedArrayLength.call(value) !== 32)
			throw unavailable();
		copy = Buffer.allocUnsafe(32);
		let offset = 0;
		for (const byte of typedArrayValues.call(value)) {
			if (offset >= copy.length) throw unavailable();
			copy[offset++] = byte;
		}
		if (offset !== copy.length) throw unavailable();
		return copy;
	} catch {
		copy?.fill(0);
		throw unavailable();
	}
}

function capture(options, mode) {
	let key;
	try {
		const value = capturePlainData(options, fields);
		if (
			Object.keys(value).length !== fields.length ||
			!(value.db instanceof DatabaseSync) ||
			utilTypes.isProxy(value.db) ||
			value.db.isTransaction !== true ||
			![
				value.installationId,
				value.storeId,
				value.generationId,
				value.epochId,
				value.policyVersion,
			].every((part) => typeof part === "string" && id.test(part)) ||
			typeof value.assertFence !== "function" ||
			utilTypes.isProxy(value.assertFence) ||
			!Number.isSafeInteger(value.maxRows) ||
			value.maxRows < 0 ||
			!Number.isSafeInteger(value.maxBytes) ||
			value.maxBytes < 1
		)
			throw unavailable();
		if (mode === "runtime") {
			const files = value.db.prepare("PRAGMA database_list").all();
			if (
				files.length !== 1 ||
				files[0].name !== "main" ||
				![runtimeSpoolPath, "/proc/self/fd/3"].includes(files[0].file)
			)
				throw unavailable();
		}
		key = copyKey(value.integrityKey);
		return Object.freeze({ ...value, integrityKey: key });
	} catch {
		key?.fill(0);
		throw unavailable();
	}
}

export function prepareOperationalOrderedSpoolCheckpointV2ContextFixtureEngine(
	options,
	...extra
) {
	assertFixtureEnvironment();
	if (extra.length !== 0) throw unavailable();
	const bound = capture(options, "fixture");
	const capability = Object.freeze(Object.create(null));
	contexts.set(capability, { bound, mode: "fixture" });
	return capability;
}

export function prepareOperationalOrderedSpoolCheckpointV2ContextRuntimeEngine(
	options,
	...extra
) {
	assertRuntimeEnvironment();
	if (extra.length !== 0) throw unavailable();
	const bound = capture(options, "runtime");
	const capability = Object.freeze(Object.create(null));
	contexts.set(capability, { bound, mode: "runtime" });
	return capability;
}

export function consumeOperationalOrderedSpoolCheckpointV2ContextEngine(
	capability,
	...extra
) {
	const state = contexts.get(capability);
	if (!state) throw unavailable();
	contexts.delete(capability);
	try {
		if (state.mode === "fixture") assertFixtureEnvironment();
		else assertRuntimeEnvironment();
		if (extra.length !== 0) throw unavailable();
		return state.bound;
	} catch {
		state.bound.integrityKey.fill(0);
		throw unavailable();
	}
}
