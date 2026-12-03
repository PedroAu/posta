// Durable, closed loader for a finalized recovery replay handoff. Production
// accepts only one fixed systemd credential and one fixed workspace root. It
// never opens SQLite, exposes a path, contacts a provider or grants authority.
import { createHash, timingSafeEqual } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readSync,
	realpathSync,
} from "node:fs";
import { join } from "node:path";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-coordinator-recovery-staging-only.service";
const fixed = Object.freeze({
	workspaceRoot: "/var/lib/posta-recovery/workspaces",
	credentialDirectory: `/run/credentials/${unit}`,
});
const names = Object.freeze({
	reference: "posta-recovery-replay-handoff-ref",
	handoff: "replay-handoff.json",
	report: "replay-report.json",
	main: "main.sqlite",
	spool: "spool.sqlite",
	dirty: "generation.dirty",
	manifest: "manifest.json",
	required: "reconciliation.required",
	claimed: "replay.claimed",
});
const exactWorkspaceEntries = Object.freeze(
	Object.values(names).slice(1).sort(),
);
const referenceFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"handoffSha256",
]);
const handoffFields = Object.freeze([
	"version",
	"protocol",
	"workspaceId",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"inventoryManifestSha256",
	"sourceMainSha256",
	"sourceSpoolSha256",
	"dirtySha256",
	"replayReportSha256",
	"replayedMainSha256",
	"replayedSpoolSha256",
	"phase",
]);
const manifestFields = Object.freeze([
	"version",
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"rootDigest",
	"bindingDigest",
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
]);
const reportFields = Object.freeze([
	"version",
	"phase",
	"installationId",
	"tenantId",
	"generationId",
	"policyVersion",
	"startedAt",
	"finishedAt",
	"batchLimit",
	"examined",
	"applied",
	"alreadyApplied",
	"quarantined",
	"deferred",
	"reconciliationRequired",
	"clean",
	"authorityCurrent",
	"authorityHeadVerified",
	"physicalTableBound",
	"externalOutcomeConfirmed",
	"admission",
	"ack",
	"deletePermitted",
	"send",
	"productionReady",
	"copies",
]);
const copyFields = Object.freeze([
	"mainSha256",
	"spoolSha256",
	"dirtySha256",
	"mainSize",
	"spoolSize",
]);
const closedGates = Object.freeze([
	"clean",
	"authorityCurrent",
	"authorityHeadVerified",
	"physicalTableBound",
	"externalOutcomeConfirmed",
	"admission",
	"ack",
	"deletePermitted",
	"send",
	"productionReady",
]);
const id = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const workspaceId = /^recovery-[A-Za-z0-9_-]{6,64}$/;
const digest = /^[a-f0-9]{64}$/;
const unavailable = () => new Error("operational recovery handoff unavailable");
const capabilities = new WeakMap();
const sessions = new WeakMap();
const stableFields = Object.freeze([
	"dev",
	"ino",
	"uid",
	"gid",
	"mode",
	"nlink",
	"size",
	"mtimeMs",
	"ctimeMs",
]);

const sameStat = (left, right) =>
	stableFields.every((field) => left[field] === right[field]);
const ownedBy = (expected, actual) =>
	Array.isArray(expected) ? expected.includes(actual) : expected === actual;

function canonical(bytes, fields, maxBytes) {
	let value;
	try {
		value = parseStrictJson(bytes, { maxBytes, maxDepth: 16 });
	} catch {
		throw unavailable();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).length !== fields.length ||
		fields.some((field) => !Object.hasOwn(value, field))
	)
		throw unavailable();
	const normalized = Object.fromEntries(
		fields.map((field) => [field, value[field]]),
	);
	if (!Buffer.from(`${JSON.stringify(normalized)}\n`).equals(bytes))
		throw unavailable();
	return Object.freeze(normalized);
}

function assertNoWrite(path, directory) {
	try {
		accessSync(path, constants.R_OK | (directory ? constants.X_OK : 0));
	} catch {
		throw unavailable();
	}
	try {
		accessSync(path, constants.W_OK);
	} catch (error) {
		if (["EACCES", "EPERM"].includes(error?.code)) return;
		throw unavailable();
	}
	throw unavailable();
}

function inspectDirectory(path, owner, mode, readOnly = false, groups) {
	try {
		if (realpathSync(path) !== path) throw unavailable();
		const stat = lstatSync(path);
		if (
			!stat.isDirectory() ||
			!ownedBy(owner, stat.uid) ||
			(groups && !ownedBy(groups, stat.gid)) ||
			(stat.mode & 0o777) !== mode
		)
			throw unavailable();
		if (readOnly) assertNoWrite(path, true);
		return stat;
	} catch {
		throw unavailable();
	}
}

function openPinned(path, limit, owner, modes, readOnly = false, groups) {
	let fd;
	try {
		if (realpathSync(path) !== path) throw unavailable();
		fd = openSync(
			path,
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC |
				constants.O_NONBLOCK,
		);
		const before = fstatSync(fd);
		if (
			!before.isFile() ||
			before.nlink !== 1 ||
			!ownedBy(owner, before.uid) ||
			(groups && !ownedBy(groups, before.gid)) ||
			!modes.includes(before.mode & 0o777) ||
			before.size < 1 ||
			before.size > limit
		)
			throw unavailable();
		if (readOnly) assertNoWrite(path, false);
		return Object.freeze({ fd, before });
	} catch {
		if (fd !== undefined) {
			try {
				closeSync(fd);
			} catch {}
		}
		throw unavailable();
	}
}

function readPinned(path, limit, owner, modes, readOnly = false, groups) {
	const opened = openPinned(path, limit, owner, modes, readOnly, groups);
	try {
		const bytes = Buffer.allocUnsafe(opened.before.size);
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(
				opened.fd,
				bytes,
				offset,
				bytes.length - offset,
				null,
			);
			if (!count) throw unavailable();
			offset += count;
		}
		const after = fstatSync(opened.fd);
		const current = lstatSync(path);
		if (!sameStat(opened.before, after) || !sameStat(opened.before, current))
			throw unavailable();
		return Object.freeze({ bytes, stat: opened.before });
	} finally {
		closeSync(opened.fd);
	}
}

function hashPinned(path, limit, owner, modes, expected, groups) {
	const opened = openPinned(path, limit, owner, modes, false, groups);
	const chunk = Buffer.allocUnsafe(64 * 1024);
	const hash = createHash("sha256");
	try {
		let offset = 0;
		while (offset < opened.before.size) {
			const count = readSync(
				opened.fd,
				chunk,
				0,
				Math.min(chunk.length, opened.before.size - offset),
				null,
			);
			if (!count) throw unavailable();
			hash.update(chunk.subarray(0, count));
			offset += count;
		}
		const after = fstatSync(opened.fd);
		const current = lstatSync(path);
		const actual = hash.digest();
		const wanted = Buffer.from(expected, "hex");
		if (
			!sameStat(opened.before, after) ||
			!sameStat(opened.before, current) ||
			wanted.length !== actual.length ||
			!timingSafeEqual(wanted, actual)
		)
			throw unavailable();
		return opened.before;
	} finally {
		chunk.fill(0);
		closeSync(opened.fd);
	}
}

function parseReference(bytes) {
	const value = canonical(bytes, referenceFields, 4096);
	if (
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_REF_CLOSED_V1" ||
		!workspaceId.test(value.workspaceId ?? "") ||
		!digest.test(value.handoffSha256 ?? "")
	)
		throw unavailable();
	return value;
}

function parseHandoff(bytes, reference) {
	const value = canonical(bytes, handoffFields, 16384);
	if (
		value.version !== 1 ||
		value.protocol !== "OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V1" ||
		value.workspaceId !== reference.workspaceId ||
		value.phase !== "COPY_REPLAYED_CLOSED" ||
		![
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
		].every((field) => id.test(value[field] ?? "")) ||
		handoffFields
			.filter((field) => field.endsWith("Sha256"))
			.some((field) => !digest.test(value[field] ?? ""))
	)
		throw unavailable();
	return value;
}

function parseManifest(bytes, handoff) {
	const value = canonical(bytes, manifestFields, 16384);
	if (
		value.version !== 1 ||
		value.installationId !== handoff.installationId ||
		value.storeId !== handoff.storeId ||
		value.generationId !== handoff.generationId ||
		value.epochId !== handoff.epochId ||
		value.policyVersion !== handoff.policyVersion ||
		value.mainSha256 !== handoff.sourceMainSha256 ||
		value.spoolSha256 !== handoff.sourceSpoolSha256 ||
		value.dirtySha256 !== handoff.dirtySha256 ||
		![value.rootDigest, value.bindingDigest].every((value) =>
			digest.test(value ?? ""),
		)
	)
		throw unavailable();
	return value;
}

function parseReport(bytes, handoff) {
	const value = canonical(bytes, reportFields, 65536);
	const copies = value.copies;
	const normalizedCopies =
		copies && typeof copies === "object" && !Array.isArray(copies)
			? Object.fromEntries(copyFields.map((field) => [field, copies[field]]))
			: undefined;
	const canonicalTime = (time) =>
		typeof time === "string" &&
		Number.isFinite(Date.parse(time)) &&
		new Date(time).toISOString() === time;
	if (
		value.version !== 1 ||
		value.phase !== "COPY_REPLAYED_CLOSED" ||
		value.installationId !== handoff.installationId ||
		value.generationId !== handoff.generationId ||
		value.policyVersion !== handoff.policyVersion ||
		!id.test(value.tenantId ?? "") ||
		!canonicalTime(value.startedAt) ||
		!canonicalTime(value.finishedAt) ||
		Date.parse(value.finishedAt) < Date.parse(value.startedAt) ||
		value.batchLimit !== 100 ||
		!["examined", "applied", "alreadyApplied", "quarantined", "deferred"].every(
			(field) =>
				Number.isSafeInteger(value[field]) &&
				value[field] >= 0 &&
				value[field] <= value.batchLimit,
		) ||
		value.quarantined !== 0 ||
		value.deferred !== 0 ||
		value.examined !== value.applied + value.alreadyApplied ||
		value.reconciliationRequired !== true ||
		closedGates.some((field) => value[field] !== false) ||
		!copies ||
		typeof copies !== "object" ||
		Array.isArray(copies) ||
		Object.keys(copies).length !== copyFields.length ||
		copyFields.some((field) => !Object.hasOwn(copies, field)) ||
		JSON.stringify(copies) !== JSON.stringify(normalizedCopies) ||
		copies.mainSha256 !== handoff.replayedMainSha256 ||
		copies.spoolSha256 !== handoff.replayedSpoolSha256 ||
		copies.dirtySha256 !== handoff.dirtySha256 ||
		![copies.mainSize, copies.spoolSize].every(
			(value) => Number.isSafeInteger(value) && value > 0,
		)
	)
		throw unavailable();
	return Object.freeze({
		...value,
		copies: Object.freeze(normalizedCopies),
	});
}

function inspectMarkers(workspace, owner, expectedEntries) {
	const entries = {};
	for (const [name, expected] of [
		[names.required, "POSTA_RECOVERY_RECONCILIATION_REQUIRED_V1\n"],
		[names.claimed, "POSTA_RECOVERY_REPLAY_CLAIMED_V1\n"],
	]) {
		const input = readPinned(join(workspace, name), 4096, owner, [0o400], true);
		try {
			if (!input.bytes.equals(Buffer.from(expected))) throw unavailable();
			const sha256 = createHash("sha256").update(input.bytes).digest("hex");
			const prior = expectedEntries?.[name];
			if (
				prior &&
				(!sameStat(input.stat, prior.stat) || sha256 !== prior.sha256)
			)
				throw unavailable();
			entries[name] = Object.freeze({ stat: input.stat, sha256 });
		} finally {
			input.bytes.fill(0);
		}
	}
	return Object.freeze(entries);
}

function loadUnsafe(config) {
	const { owner } = config;
	if (!Number.isSafeInteger(owner) || owner < 0) throw unavailable();
	const rootBefore = inspectDirectory(config.workspaceRoot, owner, 0o700);
	const credentialBefore = inspectDirectory(
		config.credentialDirectory,
		config.credentialOwner,
		0o500,
		true,
		config.credentialGroup,
	);
	const referenceInput = readPinned(
		join(config.credentialDirectory, names.reference),
		4096,
		config.credentialOwner,
		[0o400, 0o440],
		true,
		config.credentialGroup,
	);
	let reference;
	let referenceSha256;
	try {
		referenceSha256 = createHash("sha256")
			.update(referenceInput.bytes)
			.digest("hex");
		reference = parseReference(referenceInput.bytes);
	} finally {
		referenceInput.bytes.fill(0);
	}
	const workspace = join(config.workspaceRoot, reference.workspaceId);
	const workspaceBefore = inspectDirectory(workspace, owner, 0o700);
	if (
		readdirSync(workspace).sort().join("\0") !==
		exactWorkspaceEntries.join("\0")
	)
		throw unavailable();
	const handoffInput = readPinned(
		join(workspace, names.handoff),
		16384,
		owner,
		[0o400],
		true,
	);
	let handoff;
	try {
		const actual = createHash("sha256").update(handoffInput.bytes).digest();
		const expected = Buffer.from(reference.handoffSha256, "hex");
		if (expected.length !== actual.length || !timingSafeEqual(expected, actual))
			throw unavailable();
		handoff = parseHandoff(handoffInput.bytes, reference);
	} finally {
		handoffInput.bytes.fill(0);
	}
	const manifestInput = readPinned(
		join(workspace, names.manifest),
		16384,
		owner,
		[0o400],
		true,
	);
	let manifest;
	try {
		const manifestHash = createHash("sha256")
			.update(manifestInput.bytes)
			.digest("hex");
		if (manifestHash !== handoff.inventoryManifestSha256) throw unavailable();
		manifest = parseManifest(manifestInput.bytes, handoff);
	} finally {
		manifestInput.bytes.fill(0);
	}
	const reportInput = readPinned(
		join(workspace, names.report),
		65536,
		owner,
		[0o400],
		true,
	);
	let report;
	try {
		const reportHash = createHash("sha256")
			.update(reportInput.bytes)
			.digest("hex");
		if (reportHash !== handoff.replayReportSha256) throw unavailable();
		report = parseReport(reportInput.bytes, handoff);
	} finally {
		reportInput.bytes.fill(0);
	}
	const files = Object.freeze({
		main: Object.freeze({
			path: join(workspace, names.main),
			stat: hashPinned(
				join(workspace, names.main),
				536870912,
				owner,
				[0o600],
				handoff.replayedMainSha256,
			),
			sha256: handoff.replayedMainSha256,
		}),
		spool: Object.freeze({
			path: join(workspace, names.spool),
			stat: hashPinned(
				join(workspace, names.spool),
				536870912,
				owner,
				[0o600],
				handoff.replayedSpoolSha256,
			),
			sha256: handoff.replayedSpoolSha256,
		}),
		dirty: Object.freeze({
			path: join(workspace, names.dirty),
			stat: hashPinned(
				join(workspace, names.dirty),
				4096,
				owner,
				[0o600],
				handoff.dirtySha256,
			),
			sha256: handoff.dirtySha256,
		}),
	});
	if (
		files.main.stat.size !== report.copies.mainSize ||
		files.spool.stat.size !== report.copies.spoolSize
	)
		throw unavailable();
	const markers = inspectMarkers(workspace, owner);
	for (const suffix of ["-wal", "-shm", "-journal"])
		for (const name of [names.main, names.spool]) {
			try {
				lstatSync(join(workspace, `${name}${suffix}`));
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		}
	if (
		!sameStat(rootBefore, lstatSync(config.workspaceRoot)) ||
		!sameStat(credentialBefore, lstatSync(config.credentialDirectory)) ||
		!sameStat(workspaceBefore, lstatSync(workspace))
	)
		throw unavailable();
	const capability = Object.freeze(Object.create(null));
	capabilities.set(capability, {
		used: false,
		config,
		rootStat: rootBefore,
		credentialStat: credentialBefore,
		workspace,
		workspaceStat: workspaceBefore,
		reference: Object.freeze({ ...reference }),
		referenceStat: referenceInput.stat,
		referenceSha256,
		handoff: Object.freeze({ ...handoff }),
		handoffStat: handoffInput.stat,
		manifest: Object.freeze({ ...manifest }),
		manifestStat: manifestInput.stat,
		report,
		reportStat: reportInput.stat,
		files,
		markers,
	});
	return capability;
}

function load(config) {
	try {
		return loadUnsafe(config);
	} catch {
		throw unavailable();
	}
}

function revalidate(state) {
	if (
		!sameStat(state.rootStat, lstatSync(state.config.workspaceRoot)) ||
		!sameStat(
			state.credentialStat,
			lstatSync(state.config.credentialDirectory),
		) ||
		!sameStat(state.workspaceStat, lstatSync(state.workspace)) ||
		readdirSync(state.workspace).sort().join("\0") !==
			exactWorkspaceEntries.join("\0")
	)
		throw unavailable();
	for (const [name, stat, limit, owner, modes, expected, groups] of [
		[
			names.reference,
			state.referenceStat,
			4096,
			state.config.credentialOwner,
			[0o400, 0o440],
			state.referenceSha256,
			state.config.credentialGroup,
		],
		[
			names.handoff,
			state.handoffStat,
			16384,
			state.config.owner,
			[0o400],
			state.reference.handoffSha256,
		],
		[
			names.manifest,
			state.manifestStat,
			16384,
			state.config.owner,
			[0o400],
			state.handoff.inventoryManifestSha256,
		],
		[
			names.report,
			state.reportStat,
			65536,
			state.config.owner,
			[0o400],
			state.handoff.replayReportSha256,
		],
	]) {
		const path =
			name === names.reference
				? join(state.config.credentialDirectory, name)
				: join(state.workspace, name);
		const current = hashPinned(path, limit, owner, modes, expected, groups);
		if (!sameStat(current, stat)) throw unavailable();
	}
	for (const entry of Object.values(state.files)) {
		const current = hashPinned(
			entry.path,
			entry.stat.size,
			state.config.owner,
			[0o600],
			entry.sha256,
		);
		if (!sameStat(current, entry.stat)) throw unavailable();
	}
	inspectMarkers(state.workspace, state.config.owner, state.markers);
	for (const suffix of ["-wal", "-shm", "-journal"])
		for (const name of [names.main, names.spool]) {
			try {
				lstatSync(join(state.workspace, `${name}${suffix}`));
				throw unavailable();
			} catch (error) {
				if (error?.code !== "ENOENT") throw error;
			}
		}
}

function productionConfig() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.CREDENTIALS_DIRECTORY !== fixed.credentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 2 ||
		typeof process.geteuid !== "function" ||
		typeof process.getegid !== "function" ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid() ||
		process.geteuid() <= 0
	)
		throw unavailable();
	return Object.freeze({
		...fixed,
		owner: process.geteuid(),
		credentialOwner: Object.freeze([0, process.geteuid()]),
		credentialGroup: Object.freeze([0, process.getegid()]),
	});
}

export function loadOperationalRecoveryReplayHandoff() {
	return load(productionConfig());
}

export function prepareOperationalRecoveryReplayHandoffFixture(config) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!config ||
		Object.keys(config).sort().join(",") !==
			"credentialDirectory,workspaceRoot" ||
		!Object.values(config).every(
			(value) => typeof value === "string" && value.startsWith("/"),
		)
	)
		throw unavailable();
	const owner = process.geteuid?.() ?? process.getuid?.();
	const group = process.getegid?.() ?? process.getgid?.();
	if (
		!Number.isSafeInteger(owner) ||
		owner < 0 ||
		!Number.isSafeInteger(group) ||
		group < 0
	)
		throw unavailable();
	return load(
		Object.freeze({
			...config,
			owner,
			credentialOwner: Object.freeze([owner]),
			credentialGroup: Object.freeze([group]),
		}),
	);
}

export function claimOperationalRecoveryReplayHandoff(capability) {
	const state = capabilities.get(capability);
	if (!state || state.used) throw unavailable();
	try {
		revalidate(state);
	} catch {
		throw unavailable();
	}
	state.used = true;
	const session = Object.freeze(Object.create(null));
	sessions.set(session, state);
	return session;
}

export function inspectOperationalRecoveryReplayHandoff(session) {
	const state = sessions.get(session);
	if (!state) throw unavailable();
	try {
		revalidate(state);
	} catch {
		throw unavailable();
	}
	return Object.freeze({
		protocol: state.handoff.protocol,
		workspaceId: state.handoff.workspaceId,
		installationId: state.handoff.installationId,
		storeId: state.handoff.storeId,
		generationId: state.handoff.generationId,
		epochId: state.handoff.epochId,
		policyVersion: state.handoff.policyVersion,
		handoffSha256: state.reference.handoffSha256,
		inventoryManifestSha256: state.handoff.inventoryManifestSha256,
		sourceMainSha256: state.handoff.sourceMainSha256,
		sourceSpoolSha256: state.handoff.sourceSpoolSha256,
		dirtySha256: state.handoff.dirtySha256,
		replayReportSha256: state.handoff.replayReportSha256,
		replayedMainSha256: state.handoff.replayedMainSha256,
		replayedSpoolSha256: state.handoff.replayedSpoolSha256,
		reconciliationRequired: true,
		clean: false,
		authorityCurrent: false,
		authorityHeadVerified: false,
		recoveryValidated: false,
		recoveryPermitted: false,
		activationPermitted: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		retryPermitted: false,
		send: false,
		productionReady: false,
	});
}
