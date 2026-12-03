import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	sign,
	X509Certificate,
} from "node:crypto";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import * as publicSurface from "../server/intake/operational-recovery-replay-inputs.mjs";
import {
	consumeProtectedRecoveryReplayInputs,
	destroyProtectedRecoveryReplayInputs,
	inspectProtectedRecoveryReplayInputs,
	recoveryClosedBindingBytesForFixture,
} from "../server/intake/operational-recovery-replay-inputs-engine.mjs";
import { loadProtectedRecoveryReplayInputsFixture } from "./helpers/protected-recovery-replay-inputs-fixture.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);
const names = {
	manifest: "posta-recovery-replay-manifest",
	keyring: "posta-recovery-keyring",
	trust: "posta-recovery-sns-trust",
	main: "posta-recovery-main-closed",
	dlq: "posta-recovery-dlq-closed",
};

function makeCertificate(directory) {
	const key = join(directory, "sns.key");
	const cert = join(directory, "sns.pem");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			key,
			"-out",
			cert,
			"-days",
			"1",
			"-subj",
			"/CN=sns.us-east-2.amazonaws.com",
		],
		{ stdio: "ignore" },
	);
	return readFileSync(cert, "utf8");
}

function signedBinding({
	identity,
	kind,
	privateKey,
	publicKeyPem,
	overrides,
}) {
	const value = {
		version: 1,
		kind,
		installationId: identity.installationId,
		subjectId: kind === "main" ? identity.storeId : identity.dlqSessionId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		rootVersion: identity.rootVersion,
		bindingDigest:
			kind === "main" ? identity.mainBindingDigest : identity.dlqBindingDigest,
		phase: "CLOSED",
		observedStatus: "DYNAMO_OBSERVED_CLOSED",
		observedAt: "2026-11-30T12:00:00.000Z",
		observerKeyId: "observer-key-v1",
		authorityCurrent: false,
		authorityHeadVerified: false,
		physicalTableBound: false,
		...overrides,
	};
	const previous = {
		NODE_ENV: process.env.NODE_ENV,
		POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	};
	let bytes;
	try {
		process.env.NODE_ENV = "test";
		process.env.POSTA_TEST_SLICE = "1";
		bytes = recoveryClosedBindingBytesForFixture(value);
	} finally {
		for (const [key, old] of Object.entries(previous)) {
			if (old === undefined) delete process.env[key];
			else process.env[key] = old;
		}
	}
	return {
		...value,
		signature: sign(null, bytes, privateKey).toString("base64url"),
		publicKeyPem,
	};
}

function fixture(options = {}) {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-replay-inputs-")),
	);
	const certificatePem = makeCertificate(parent);
	const certificate = new X509Certificate(certificatePem);
	const observer = generateKeyPairSync("ed25519");
	const publicKeyPem = observer.publicKey.export({
		type: "spki",
		format: "pem",
	});
	const identity = {
		installationId: "fixture-installation",
		tenantId: "fixture-tenant",
		storeId: "fixture-store",
		dlqSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		generationId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		epochId: "fixture-epoch",
		policyVersion: "fixture-policy",
		rootVersion: "17",
		mainBindingDigest: "1".repeat(64),
		dlqBindingDigest: "2".repeat(64),
	};
	const material = {
		dedup: Buffer.alloc(32, 3),
		payload: Buffer.alloc(32, 4),
	};
	const keyring = {
		version: 1,
		installationId: identity.installationId,
		entries: options.entries ?? [
			{
				purpose: "dedup",
				keyId: "dedup-key",
				epochId: identity.epochId,
				material: material.dedup.toString("base64url"),
			},
			{
				purpose: "payload",
				keyId: "payload-key",
				epochId: identity.epochId,
				material: material.payload.toString("base64url"),
			},
		],
	};
	const certificateUrl =
		"https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem";
	const trust = {
		version: 1,
		installationId: identity.installationId,
		region: "us-east-2",
		topicArn: "arn:aws:sns:us-east-2:620444453976:posta-ses-events",
		certificates: [
			{
				url: certificateUrl,
				sha256: sha256(certificate.raw),
				pem: certificatePem,
			},
		],
	};
	const main = signedBinding({
		identity,
		kind: "main",
		privateKey: observer.privateKey,
		publicKeyPem,
		overrides: options.mainOverrides,
	});
	const dlq = signedBinding({
		identity,
		kind: "dlq",
		privateKey: observer.privateKey,
		publicKeyPem,
		overrides: options.dlqOverrides,
	});
	const inputs = {
		keyring: canonical(keyring),
		trust: canonical(trust),
		main: canonical(main),
		dlq: canonical(dlq),
	};
	const manifest = {
		version: 2,
		installationId: identity.installationId,
		tenantId: identity.tenantId,
		storeId: identity.storeId,
		dlqSessionId: identity.dlqSessionId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		policyVersion: identity.policyVersion,
		rootVersion: identity.rootVersion,
		mainSha256: "3".repeat(64),
		spoolSha256: "4".repeat(64),
		dirtySha256: "5".repeat(64),
		inventoryManifestSha256: "6".repeat(64),
		keyringSha256: sha256(inputs.keyring),
		snsTrustSha256: sha256(inputs.trust),
		mainBindingSha256: sha256(inputs.main),
		dlqBindingSha256: sha256(inputs.dlq),
		mainBindingDigest: identity.mainBindingDigest,
		dlqBindingDigest: identity.dlqBindingDigest,
		observerPublicKeySha256: sha256(
			observer.publicKey.export({ type: "spki", format: "der" }),
		),
	};
	for (const [key, bytes] of Object.entries({
		manifest: canonical(manifest),
		...inputs,
	})) {
		writeFileSync(join(parent, names[key]), bytes, { mode: 0o400 });
	}
	chmodSync(parent, 0o500);
	return {
		parent,
		identity,
		material,
		certificatePem,
		certificateUrl,
	};
}

function cleanup(f) {
	try {
		chmodSync(f.parent, 0o700);
		for (const name of Object.values(names))
			chmodSync(join(f.parent, name), 0o600);
	} catch {}
	rmSync(f.parent, { recursive: true, force: true });
}

test("sealed replay inputs expose only opaque, closed and single-use capabilities", () => {
	const f = fixture();
	try {
		const capability = loadProtectedRecoveryReplayInputsFixture(f.parent);
		assert.equal(JSON.stringify(capability), "{}");
		assert.deepEqual(Object.keys(publicSurface), [
			"loadProtectedRecoveryReplayInputs",
		]);
		const session = consumeProtectedRecoveryReplayInputs(capability);
		assert.equal(JSON.stringify(session), "{}");
		const inspected = inspectProtectedRecoveryReplayInputs(session);
		assert.equal(inspected.identity.version, 2);
		assert.equal(inspected.identity.installationId, f.identity.installationId);
		assert.equal(inspected.bindings.main.phase, "CLOSED");
		assert.equal(inspected.bindings.dlq.phase, "CLOSED");
		assert.equal(inspected.authorityCurrent, false);
		assert.equal(inspected.authorityHeadVerified, false);
		assert.equal(inspected.physicalTableBound, false);
		assert.equal(inspected.admission, false);
		assert.equal(inspected.ack, false);
		assert.equal(inspected.deletePermitted, false);
		assert.equal(inspected.send, false);
		const payload = inspected.keyProvider.readById(
			"payload",
			"payload-key",
			f.identity.epochId,
		);
		assert.deepEqual(payload, f.material.payload);
		const secondPayload = inspected.keyProvider.readById(
			"payload",
			"payload-key",
			f.identity.epochId,
		);
		payload.fill(9);
		assert.deepEqual(
			inspected.keyProvider.readById(
				"payload",
				"payload-key",
				f.identity.epochId,
			),
			f.material.payload,
		);
		assert.equal(
			inspected.trust.certificateFor(f.certificateUrl),
			f.certificatePem,
		);
		assert.equal(
			JSON.stringify(inspected).includes(
				f.material.payload.toString("base64url"),
			),
			false,
		);
		assert.throws(
			() => consumeProtectedRecoveryReplayInputs(capability),
			/inputs unavailable/,
		);
		destroyProtectedRecoveryReplayInputs(session);
		assert.equal(
			payload.every((byte) => byte === 0),
			true,
		);
		assert.equal(
			secondPayload.every((byte) => byte === 0),
			true,
		);
		assert.throws(
			() => inspectProtectedRecoveryReplayInputs(session),
			/inputs unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("hash, signed identity and CLOSED phase mismatches fail before capability release", () => {
	const fixtures = [
		fixture({ mainOverrides: { phase: "ACTIVE" } }),
		fixture({ dlqOverrides: { generationId: "other-generation" } }),
		fixture({ mainOverrides: { authorityCurrent: true } }),
		fixture({ mainOverrides: { observedAt: "not-a-timestamp" } }),
		fixture(),
	];
	try {
		chmodSync(fixtures[4].parent, 0o700);
		const keyring = join(fixtures[4].parent, names.keyring);
		chmodSync(keyring, 0o600);
		writeFileSync(keyring, `${readFileSync(keyring, "utf8")} `);
		chmodSync(keyring, 0o400);
		chmodSync(fixtures[4].parent, 0o500);
		for (const f of fixtures)
			assert.throws(
				() => loadProtectedRecoveryReplayInputsFixture(f.parent),
				/inputs unavailable/,
			);
	} finally {
		for (const f of fixtures) cleanup(f);
	}
});

test("duplicate, missing and reused key material is rejected", () => {
	const base = [
		{
			purpose: "dedup",
			keyId: "dedup-key",
			epochId: "fixture-epoch",
			material: Buffer.alloc(32, 3).toString("base64url"),
		},
		{
			purpose: "payload",
			keyId: "payload-key",
			epochId: "fixture-epoch",
			material: Buffer.alloc(32, 4).toString("base64url"),
		},
	];
	const fixtures = [
		fixture({ entries: [base[0], { ...base[0] }, base[1]] }),
		fixture({ entries: [base[0], { ...base[1], material: base[0].material }] }),
		fixture({
			entries: [
				base[0],
				{
					...base[0],
					keyId: "second-dedup",
					material: Buffer.alloc(32, 5).toString("base64url"),
				},
			],
		}),
		fixture({
			entries: [
				base[0],
				{
					...base[0],
					keyId: "historical-dedup",
					material: Buffer.alloc(32, 6).toString("base64url"),
				},
			],
		}),
	];
	try {
		for (const f of fixtures)
			assert.throws(
				() => loadProtectedRecoveryReplayInputsFixture(f.parent),
				/inputs unavailable/,
			);
	} finally {
		for (const f of fixtures) cleanup(f);
	}
});

test("writable, world-readable and symlinked credentials fail closed", () => {
	const fixtures = [fixture(), fixture(), fixture()];
	try {
		chmodSync(fixtures[0].parent, 0o700);
		chmodSync(join(fixtures[0].parent, names.keyring), 0o600);
		chmodSync(fixtures[0].parent, 0o500);
		chmodSync(fixtures[1].parent, 0o505);
		chmodSync(fixtures[2].parent, 0o700);
		const manifest = join(fixtures[2].parent, names.manifest);
		const target = join(fixtures[2].parent, "manifest.real");
		renameSync(manifest, target);
		symlinkSync(target, manifest);
		chmodSync(fixtures[2].parent, 0o500);
		for (const f of fixtures)
			assert.throws(
				() => loadProtectedRecoveryReplayInputsFixture(f.parent),
				/inputs unavailable/,
			);
	} finally {
		for (const f of fixtures) cleanup(f);
	}
});

test("post-load credential drift is detected before secrets are exposed", () => {
	const f = fixture();
	try {
		const capability = loadProtectedRecoveryReplayInputsFixture(f.parent);
		chmodSync(f.parent, 0o700);
		chmodSync(join(f.parent, names.trust), 0o600);
		chmodSync(f.parent, 0o500);
		assert.throws(
			() => consumeProtectedRecoveryReplayInputs(capability),
			/inputs unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("production loader stays fixed and refuses the current non-systemd context", () => {
	assert.throws(
		() => publicSurface.loadProtectedRecoveryReplayInputs(),
		/inputs unavailable/,
	);
});
