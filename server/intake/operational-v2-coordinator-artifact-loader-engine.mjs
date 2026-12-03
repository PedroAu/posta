// Authenticates a fixed, read-only artifact snapshot. This is not an authority
// capability: fresh witness receipts, journal validation and fencing remain
// required. FD25 is an independently pinned public anchor digest, not a secret.
import { createHash, createPublicKey } from "node:crypto";
import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { capturePlainData } from "../plain-data.mjs";
import { parseStrictJson } from "./strict-json.mjs";
import { captureSignedWitnessPlan } from "./experimental-signed-witness.mjs";
import { loadMediatorRecord } from "./mediator-binding-loader.mjs";
import { loadDlqMediatorRecord } from "./dlq-mediator-binding-loader.mjs";
import { verifyOperationalAuthorityHandoverClosed } from "./operational-authority-handover-closed-contract.mjs";

const directory = "/run/credentials/posta-intake-coordinator.service";
const protocol = "POSTA_COORDINATOR_V2_ARTIFACT_ANCHOR_V1";
const unavailable = () => new Error("coordinator v2 artifacts unavailable");
const authenticatedSnapshots = new WeakMap();
const hash = /^[a-f0-9]{64}$/;
const fields = Object.freeze({
	handover: ["posta-authority-v2-handover.json", "handoverSha256", 65_536],
	mainPlan: ["posta-authority-v2-main-plan.json", "mainPlanSha256", 16_384],
	dlqPlan: ["posta-authority-v2-dlq-plan.json", "dlqPlanSha256", 16_384],
	mainBundle: [
		"posta-authority-v2-main-bundle.json",
		"mainBundleSha256",
		16_384,
	],
	dlqBundle: ["posta-authority-v2-dlq-bundle.json", "dlqBundleSha256", 16_384],
	administrativePublicKey: [
		"posta-authority-v2-administrative-public-key.pem",
		"administrativePublicKeySha256",
		4096,
	],
	mainWitnessPublicKey: [
		"posta-authority-v2-main-witness-public-key.pem",
		"mainWitnessPublicKeySha256",
		4096,
	],
	dlqWitnessPublicKey: [
		"posta-authority-v2-dlq-witness-public-key.pem",
		"dlqWitnessPublicKeySha256",
		4096,
	],
	mainWitnessPins: [
		"posta-authority-v2-main-witness-pins.json",
		"mainWitnessPinsSha256",
		4096,
	],
	dlqWitnessPins: [
		"posta-authority-v2-dlq-witness-pins.json",
		"dlqWitnessPinsSha256",
		4096,
	],
});
const anchorFields = [
	"version",
	"protocol",
	"installationId",
	"generationId",
	"epochId",
	"rootVersion",
	"table",
	"handoverExpectedDigest",
	...Object.values(fields).map((item) => item[1]),
	"mainBindingDigest",
	"dlqBindingDigest",
	"mainRootDigest",
	"dlqRootDigest",
	"mainWitnessDigest",
	"dlqWitnessDigest",
];
const stableFields = [
	"dev",
	"ino",
	"uid",
	"gid",
	"mode",
	"nlink",
	"size",
	"mtimeNs",
	"ctimeNs",
];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const same = (a, b) => stableFields.every((key) => a[key] === b[key]);
const json = (bytes) =>
	parseStrictJson(bytes, { maxBytes: 65_536, maxDepth: 24 });

function exact(value, names) {
	const captured = capturePlainData(value, names);
	if (Object.keys(captured).length !== names.length) throw unavailable();
	return captured;
}
function nonWritable(path) {
	try {
		accessSync(path, constants.W_OK);
	} catch (error) {
		if (["EACCES", "EPERM", "EROFS"].includes(error?.code)) return;
		throw unavailable();
	}
	throw unavailable();
}
function readDescriptor(fd, maximum, owners, groups, mode) {
	const before = fstatSync(fd, { bigint: true });
	if (
		!before.isFile() ||
		before.nlink !== 1n ||
		!owners.includes(before.uid) ||
		!groups.includes(before.gid) ||
		(before.mode & 0o7777n) !== BigInt(mode) ||
		before.size < 1n ||
		before.size > BigInt(maximum)
	)
		throw unavailable();
	const bytes = Buffer.alloc(Number(before.size));
	let offset = 0;
	try {
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (!count) throw unavailable();
			offset += count;
		}
		if (!same(before, fstatSync(fd, { bigint: true }))) throw unavailable();
		return { bytes, stat: before };
	} catch (error) {
		bytes.fill(0);
		throw error;
	}
}
function readFile(config, name, maximum) {
	const path = `${config.directory}/${name}`;
	if (realpathSync(path) !== path) throw unavailable();
	const fd = openSync(
		path,
		constants.O_RDONLY |
			constants.O_NOFOLLOW |
			constants.O_NONBLOCK |
			constants.O_CLOEXEC,
	);
	let value;
	try {
		value = readDescriptor(
			fd,
			maximum,
			[0n, BigInt(config.uid)],
			[0n, BigInt(config.gid)],
			0o400,
		);
		nonWritable(path);
		if (!same(value.stat, lstatSync(path, { bigint: true })))
			throw unavailable();
		return { ...value, path };
	} catch (error) {
		value?.bytes.fill(0);
		throw error;
	} finally {
		closeSync(fd);
	}
}
function publicKey(bytes) {
	const key = createPublicKey(bytes);
	if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
		throw unavailable();
	return Object.freeze(key);
}
function sameTable(left, right) {
	return ["account", "region", "tableName", "tableId"].every(
		(name) => left[name] === right[name],
	);
}
function verifyArtifacts(anchor, artifacts) {
	const admin = publicKey(artifacts.administrativePublicKey);
	const witnessKeys = {
		main: publicKey(artifacts.mainWitnessPublicKey),
		dlq: publicKey(artifacts.dlqWitnessPublicKey),
	};
	const keyDigests = [admin, witnessKeys.main, witnessKeys.dlq].map((key) =>
		digest(key.export({ type: "spki", format: "der" })),
	);
	if (new Set(keyDigests).size !== 3) throw unavailable();
	const credential = exact(json(artifacts.handover), [
		"version",
		"protocol",
		"expectedDigest",
		"publicKey",
		"envelope",
	]);
	if (
		credential.version !== 1 ||
		credential.protocol !== "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2" ||
		credential.expectedDigest !== anchor.handoverExpectedDigest ||
		typeof credential.publicKey !== "string" ||
		credential.publicKey !==
			admin.export({ type: "spki", format: "der" }).toString("base64url")
	)
		throw unavailable();
	const verifiedHandover = verifyOperationalAuthorityHandoverClosed({
		envelope: credential.envelope,
		publicKey: admin,
		expectedDigest: anchor.handoverExpectedDigest,
	});
	const canonicalCredential = {
		version: 1,
		protocol: credential.protocol,
		expectedDigest: verifiedHandover.digest,
		publicKey: credential.publicKey,
		envelope: {
			payload: verifiedHandover.payload,
			signature: verifiedHandover.signature,
		},
	};
	if (
		!Buffer.from(`${JSON.stringify(canonicalCredential)}\n`).equals(
			artifacts.handover,
		)
	)
		throw unavailable();
	const handover = verifiedHandover.payload;
	if (
		handover.storeId !== "main" ||
		handover.installationId !== anchor.installationId ||
		handover.newGenerationId !== anchor.generationId ||
		handover.newEpochId !== anchor.epochId ||
		handover.newRootVersion !== anchor.rootVersion ||
		!sameTable(handover.table, anchor.table) ||
		verifiedHandover.signerDigest !== keyDigests[0]
	)
		throw unavailable();
	const results = {};
	for (const kind of ["main", "dlq"]) {
		const title = kind === "main" ? "Main" : "Dlq";
		const plan = captureSignedWitnessPlan(json(artifacts[`${kind}Plan`]));
		const pins = exact(json(artifacts[`${kind}WitnessPins`]), [
			"authorityDomainId",
			"objectId",
			"witnessId",
			"observerKeyId",
		]);
		if (
			![pins.authorityDomainId, pins.objectId, pins.witnessId].every(
				(value) =>
					typeof value === "string" &&
					/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value),
			) ||
			!hash.test(pins.observerKeyId ?? "")
		)
			throw unavailable();
		const pinsDigest = digest(artifacts[`${kind}WitnessPins`]);
		if (
			plan.kind !== kind ||
			plan.pending.installationId !== anchor.installationId ||
			plan.pending.generationId !== anchor.generationId ||
			plan.pending.epochId !== anchor.epochId ||
			plan.pending.rootVersion !== anchor.rootVersion ||
			!sameTable(plan.pending.table, anchor.table) ||
			plan.pending.bindingDigest !== anchor[`${kind}BindingDigest`] ||
			pinsDigest !== anchor[`${kind}WitnessDigest`] ||
			handover[`new${title}WitnessDigest`] !== pinsDigest ||
			handover[`new${title}BindingDigest`] !== anchor[`${kind}BindingDigest`] ||
			handover[`new${title}RootDigest`] !== anchor[`${kind}RootDigest`] ||
			plan.pending.subjectId !==
				(kind === "main" ? "main" : handover.newSessionId) ||
			plan.previous.installationId !== handover.installationId ||
			!sameTable(plan.previous.table, handover.table) ||
			plan.previous.generationId !== handover.oldGenerationId ||
			plan.previous.epochId !== handover.oldEpochId ||
			plan.previous.rootVersion !== handover.oldRootVersion ||
			plan.previous.bindingDigest !== handover[`old${title}BindingDigest`] ||
			plan.previous.subjectId !==
				(kind === "main" ? "main" : handover.oldSessionId)
		)
			throw unavailable();
		const bound = (
			kind === "main" ? loadMediatorRecord : loadDlqMediatorRecord
		)(artifacts[`${kind}Bundle`], {
			publicKeyPem: artifacts.administrativePublicKey.toString("utf8"),
			rootVersion: anchor.rootVersion,
			anchorDigest: anchor[`${kind}RootDigest`],
			bindingDigest: anchor[`${kind}BindingDigest`],
			installationId: anchor.installationId,
			generationId: anchor.generationId,
			epochId: anchor.epochId,
			...(kind === "main"
				? { storeId: "main" }
				: { sessionId: handover.newSessionId }),
		});
		if (!sameTable(bound.envelope.payload.table, anchor.table))
			throw unavailable();
		Object.freeze(bound.publicKey);
		results[kind] = Object.freeze({
			plan,
			pins,
			pinsDigest,
			witnessPublicKey: witnessKeys[kind],
			bound,
		});
	}
	const main = results.main.bound.record;
	const dlq = results.dlq.bound.record;
	if (
		main.apiId !== dlq.apiId ||
		main.certificateSha256 !== dlq.certificateSha256 ||
		results.main.pins.objectId === results.dlq.pins.objectId ||
		results.main.pins.witnessId === results.dlq.pins.witnessId ||
		results.main.pins.observerKeyId === results.dlq.pins.observerKeyId
	)
		throw unavailable();
	return Object.freeze({
		...results,
		verifiedHandover,
		anchor,
		authorityCurrent: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	});
}

function load(config, pinFd, pinOwner) {
	const buffers = [];
	try {
		const pin = readDescriptor(
			pinFd,
			65,
			[BigInt(pinOwner)],
			[BigInt(pinOwner === 0 ? 0 : config.gid)],
			0o444,
		);
		buffers.push(pin.bytes);
		if (
			!/^[a-f0-9]{64}\n$/.test(pin.bytes.toString("utf8")) ||
			pin.bytes.length !== 65
		)
			throw unavailable();
		const expectedDigest = pin.bytes.subarray(0, 64).toString("utf8");
		if (realpathSync(config.directory) !== config.directory)
			throw unavailable();
		const directoryStat = lstatSync(config.directory, { bigint: true });
		if (
			!directoryStat.isDirectory() ||
			![0n, BigInt(config.uid)].includes(directoryStat.uid) ||
			![0n, BigInt(config.gid)].includes(directoryStat.gid) ||
			![0o500n, 0o700n].includes(directoryStat.mode & 0o7777n)
		)
			throw unavailable();
		nonWritable(config.directory);
		const anchorFile = readFile(
			config,
			"posta-authority-v2-anchor.json",
			16_384,
		);
		buffers.push(anchorFile.bytes);
		if (digest(anchorFile.bytes) !== expectedDigest) throw unavailable();
		const anchor = exact(json(anchorFile.bytes), anchorFields);
		if (
			anchor.version !== 1 ||
			anchor.protocol !== protocol ||
			anchorFields
				.filter((name) => name.endsWith("Digest") || name.endsWith("Sha256"))
				.some((name) => !hash.test(anchor[name] ?? ""))
		)
			throw unavailable();
		exact(anchor.table, ["account", "region", "tableName", "tableId"]);
		Object.freeze(anchor.table);
		if (
			anchor.table.account !== "620444453976" ||
			anchor.table.region !== "us-east-2"
		)
			throw unavailable();
		const captured = { anchor: anchorFile };
		const artifacts = {};
		for (const [name, [filename, digestName, maximum]] of Object.entries(
			fields,
		)) {
			const value = readFile(config, filename, maximum);
			buffers.push(value.bytes);
			captured[name] = value;
			if (digest(value.bytes) !== anchor[digestName]) throw unavailable();
			artifacts[name] = value.bytes;
		}
		const snapshot = verifyArtifacts(anchor, artifacts);
		for (const value of Object.values(captured)) {
			nonWritable(value.path);
			if (!same(value.stat, lstatSync(value.path, { bigint: true })))
				throw unavailable();
		}
		if (
			!same(directoryStat, lstatSync(config.directory, { bigint: true })) ||
			!same(pin.stat, fstatSync(pinFd, { bigint: true }))
		)
			throw unavailable();
		authenticatedSnapshots.set(snapshot, () => {
			for (const value of Object.values(captured)) {
				nonWritable(value.path);
				if (!same(value.stat, lstatSync(value.path, { bigint: true })))
					throw unavailable();
			}
			if (
				!same(directoryStat, lstatSync(config.directory, { bigint: true })) ||
				!same(pin.stat, fstatSync(pinFd, { bigint: true }))
			)
				throw unavailable();
		});
		return snapshot;
	} finally {
		for (const bytes of buffers) bytes.fill(0);
	}
}

export function assertOperationalV2CoordinatorArtifacts(snapshot) {
	const revalidate = authenticatedSnapshots.get(snapshot);
	if (!revalidate) throw unavailable();
	try {
		revalidate();
	} catch {
		authenticatedSnapshots.delete(snapshot);
		throw unavailable();
	}
	return snapshot;
}

export function loadOperationalV2CoordinatorArtifacts(...unexpected) {
	if (
		unexpected.length ||
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_TEST_SLICE !== undefined ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.POSTA_COORDINATOR_ANCHOR_FD !== "25" ||
		process.env.CREDENTIALS_DIRECTORY !== directory ||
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
	return load(
		{ directory, uid: process.getuid(), gid: process.getgid() },
		25,
		0,
	);
}

export function loadOperationalV2CoordinatorArtifactsFixture(options) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const config = exact(options, ["directory", "pinFd", "uid", "gid"]);
	return load(config, config.pinFd, config.uid);
}
