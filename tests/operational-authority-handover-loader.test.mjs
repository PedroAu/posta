import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	assertOperationalAuthorityHandoverClosed,
	operationalAuthorityHandoverClosedSigningBytes,
} from "../server/intake/operational-authority-handover-closed-contract.mjs";
import * as production from "../server/intake/operational-authority-handover-loader.mjs";
import {
	claimOperationalAuthorityHandoverClosed,
	consumeOperationalAuthorityHandoverStagingGuard,
	inspectOperationalAuthorityHandoverClosed,
	loadOperationalAuthorityHandoverClosed,
	openOperationalAuthorityHandoverForStaging,
	openOperationalAuthorityHandoverForStagingGuarded,
	operationalAuthorityHandoverLoaderProductionIdentity,
	prepareOperationalAuthorityHandoverLoaderFixture,
} from "../server/intake/operational-authority-handover-loader-engine.mjs";

process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";

const credentialName = "posta-recovery-authority-handover-v2";
const h = (character) => character.repeat(64);

function generationRecordBytes(value, next) {
	const head = next ? value.newGenesis : value.oldHead;
	return Buffer.from(
		JSON.stringify([
			"posta/operational-authority-generation/v2",
			value.installationId,
			value.storeId,
			next ? value.newGenerationId : value.oldGenerationId,
			next ? value.newEpochId : value.oldEpochId,
			next ? value.newSessionId : value.oldSessionId,
			next ? value.newRootVersion : value.oldRootVersion,
			next ? value.newMainBindingDigest : value.oldMainBindingDigest,
			next ? value.newDlqBindingDigest : value.oldDlqBindingDigest,
			next ? value.newMainWitnessDigest : value.oldMainWitnessDigest,
			next ? value.newDlqWitnessDigest : value.oldDlqWitnessDigest,
			next ? value.newMainRootDigest : value.oldMainRootDigest,
			next ? value.newDlqRootDigest : value.oldDlqRootDigest,
			head.position,
			head.version,
			head.commitment,
			head.snapshot,
		]),
	);
}

function payload() {
	const value = {
		format: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		handoverId: "11111111-1111-4111-8111-111111111111",
		installationId: "posta-rhcursos",
		storeId: "main",
		oldGenerationId: "generation-old",
		newGenerationId: "generation-new",
		oldEpochId: "epoch-old",
		newEpochId: "epoch-new",
		oldSessionId: "22222222-2222-4222-8222-222222222222",
		newSessionId: "33333333-3333-4333-8333-333333333333",
		oldRootVersion: "7",
		newRootVersion: "8",
		oldMainBindingDigest: h("1"),
		newMainBindingDigest: h("2"),
		oldDlqBindingDigest: h("3"),
		newDlqBindingDigest: h("4"),
		oldMainWitnessDigest: h("5"),
		newMainWitnessDigest: h("6"),
		oldDlqWitnessDigest: h("7"),
		newDlqWitnessDigest: h("8"),
		oldMainRootDigest: h("9"),
		newMainRootDigest: h("a"),
		oldDlqRootDigest: h("b"),
		newDlqRootDigest: h("c"),
		table: {
			account: "620444453976",
			region: "us-east-2",
			tableName: "posta-authority",
			tableId: "44444444-4444-4444-8444-444444444444",
		},
		oldHead: {
			position: "19",
			version: "41",
			commitment: h("d"),
			snapshot: h("e"),
		},
		newGenesis: {
			position: "0",
			version: "42",
			commitment: h("f"),
			snapshot: h("0"),
		},
		oldDlqHead: { form: "INITIAL", state: "READY" },
	};
	return {
		...value,
		oldGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, false))
			.digest("hex"),
		newGenerationRecordSha256: createHash("sha256")
			.update(generationRecordBytes(value, true))
			.digest("hex"),
		oldDlqHeadSha256: createHash("sha256")
			.update(
				Buffer.from(
					JSON.stringify([
						"posta/operational-authority-dlq-head/v2",
						value.installationId,
						"INITIAL",
						"READY",
					]),
				),
			)
			.digest("hex"),
	};
}

function credential(overrides = {}) {
	const keys = generateKeyPairSync("ed25519");
	const signedPayload = payload();
	const signingBytes =
		operationalAuthorityHandoverClosedSigningBytes(signedPayload);
	const value = {
		version: 1,
		protocol: "OPERATIONAL_AUTHORITY_HANDOVER_CLOSED_V2",
		expectedDigest: createHash("sha256").update(signingBytes).digest("hex"),
		publicKey: keys.publicKey
			.export({ format: "der", type: "spki" })
			.toString("base64url"),
		envelope: {
			payload: signedPayload,
			signature: sign(null, signingBytes, keys.privateKey).toString(
				"base64url",
			),
		},
		...overrides,
	};
	return Buffer.from(`${JSON.stringify(value)}\n`);
}

function directoryWith(bytes = credential(), options = {}) {
	const root = mkdtempSync(join(tmpdir(), "posta-handover-loader-"));
	const directory = join(root, "credentials");
	mkdirSync(directory, { mode: 0o700 });
	writeFileSync(join(directory, credentialName), bytes, { mode: 0o400 });
	chmodSync(join(directory, credentialName), options.fileMode ?? 0o400);
	chmodSync(directory, options.directoryMode ?? 0o500);
	return { root, directory: realpathSync(directory) };
}

const close = (fixture) => {
	chmodSync(fixture.directory, 0o700);
	rmSync(fixture.root, { recursive: true, force: true });
};

test("fixed credential yields opaque one-shot capability and closed observation", () => {
	const fixture = directoryWith();
	try {
		const capability = prepareOperationalAuthorityHandoverLoaderFixture({
			credentialDirectory: fixture.directory,
		});
		assert.equal(Object.getPrototypeOf(capability), null);
		assert.equal(Object.isFrozen(capability), true);
		assert.deepEqual(Object.keys(capability), []);
		const session = claimOperationalAuthorityHandoverClosed(capability);
		assert.equal(Object.getPrototypeOf(session), null);
		assert.equal(Object.isFrozen(session), true);
		assert.throws(() => claimOperationalAuthorityHandoverClosed(capability));
		const observed = inspectOperationalAuthorityHandoverClosed(session);
		assert.equal(observed.handoverVerified, true);
		assert.equal(observed.handoverId, "11111111-1111-4111-8111-111111111111");
		for (const gate of [
			"physicalTableBound",
			"authorityCurrent",
			"authorityHeadVerified",
			"recoveryValidated",
			"recoveryPermitted",
			"activationPermitted",
			"production",
			"clean",
			"admission",
			"ack",
			"deletePermitted",
			"retryPermitted",
			"send",
			"productionReady",
		])
			assert.equal(observed[gate], false, gate);
		assert.throws(() => inspectOperationalAuthorityHandoverClosed(session));
		assert.equal("payload" in observed, false);
		assert.equal("signature" in observed, false);
	} finally {
		close(fixture);
	}
});

test("engine bridge returns the real verified brand and rejects forged tokens", () => {
	const fixture = directoryWith();
	try {
		const capability = prepareOperationalAuthorityHandoverLoaderFixture({
			credentialDirectory: fixture.directory,
		});
		const session = claimOperationalAuthorityHandoverClosed(capability);
		const verified = openOperationalAuthorityHandoverForStaging(session);
		assert.equal(assertOperationalAuthorityHandoverClosed(verified), verified);
		assert.throws(() => openOperationalAuthorityHandoverForStaging(session));
		assert.throws(() => openOperationalAuthorityHandoverForStaging({}));
		assert.throws(() =>
			assertOperationalAuthorityHandoverClosed({ ...verified }),
		);
		assert.equal(
			"openOperationalAuthorityHandoverForStaging" in production,
			false,
		);
		assert.equal(
			"prepareOperationalAuthorityHandoverLoaderFixture" in production,
			false,
		);
	} finally {
		close(fixture);
	}
});

test("guarded staging bridge detects credential drift immediately before stage", () => {
	const fixture = directoryWith();
	try {
		const capability = prepareOperationalAuthorityHandoverLoaderFixture({
			credentialDirectory: fixture.directory,
		});
		const session = claimOperationalAuthorityHandoverClosed(capability);
		const opened = openOperationalAuthorityHandoverForStagingGuarded(session);
		assert.equal(
			assertOperationalAuthorityHandoverClosed(opened.verifiedHandover),
			opened.verifiedHandover,
		);
		assert.equal(
			consumeOperationalAuthorityHandoverStagingGuard(opened.guard),
			true,
		);
		assert.throws(() =>
			consumeOperationalAuthorityHandoverStagingGuard(opened.guard),
		);
	} finally {
		close(fixture);
	}
	const drifted = directoryWith();
	try {
		const capability = prepareOperationalAuthorityHandoverLoaderFixture({
			credentialDirectory: drifted.directory,
		});
		const session = claimOperationalAuthorityHandoverClosed(capability);
		const opened = openOperationalAuthorityHandoverForStagingGuarded(session);
		const credentialPath = join(drifted.directory, credentialName);
		chmodSync(credentialPath, 0o600);
		writeFileSync(credentialPath, credential());
		chmodSync(credentialPath, 0o400);
		assert.throws(() =>
			consumeOperationalAuthorityHandoverStagingGuard(opened.guard),
		);
	} finally {
		close(drifted);
	}
});

test("signature, digest and exact canonical credential are fail-closed", () => {
	const valid = JSON.parse(credential().toString("utf8"));
	const cases = [
		Buffer.from(`${JSON.stringify({ ...valid, expectedDigest: h("0") })}\n`),
		Buffer.from(
			`${JSON.stringify({
				...valid,
				envelope: { ...valid.envelope, signature: "A".repeat(86) },
			})}\n`,
		),
		Buffer.from(JSON.stringify(valid)),
		Buffer.from(
			`${JSON.stringify({ protocol: valid.protocol, version: 1, ...valid })}\n`,
		),
	];
	for (const bytes of cases) {
		const fixture = directoryWith(bytes);
		try {
			assert.throws(() =>
				prepareOperationalAuthorityHandoverLoaderFixture({
					credentialDirectory: fixture.directory,
				}),
			);
		} finally {
			close(fixture);
		}
	}
});

test("aliases and writable or over-permissive credentials are refused", () => {
	for (const options of [{ fileMode: 0o600 }, { directoryMode: 0o700 }]) {
		const fixture = directoryWith(credential(), options);
		try {
			assert.throws(() =>
				prepareOperationalAuthorityHandoverLoaderFixture({
					credentialDirectory: fixture.directory,
				}),
			);
		} finally {
			close(fixture);
		}
	}
	const fixture = directoryWith();
	try {
		chmodSync(fixture.directory, 0o700);
		const target = join(fixture.root, "target");
		renameSync(join(fixture.directory, credentialName), target);
		symlinkSync(target, join(fixture.directory, credentialName));
		chmodSync(fixture.directory, 0o500);
		assert.throws(() =>
			prepareOperationalAuthorityHandoverLoaderFixture({
				credentialDirectory: fixture.directory,
			}),
		);
	} finally {
		close(fixture);
	}
});

test("inode, mode or byte drift invalidates an already loaded capability", () => {
	const fixture = directoryWith();
	try {
		const capability = prepareOperationalAuthorityHandoverLoaderFixture({
			credentialDirectory: fixture.directory,
		});
		chmodSync(fixture.directory, 0o700);
		const next = join(fixture.directory, "replacement");
		writeFileSync(next, credential(), { mode: 0o400 });
		renameSync(next, join(fixture.directory, credentialName));
		chmodSync(fixture.directory, 0o500);
		assert.throws(() => claimOperationalAuthorityHandoverClosed(capability));
		assert.throws(() => claimOperationalAuthorityHandoverClosed(capability));
	} finally {
		close(fixture);
	}
});

test("production surface is fixed, zero-argument and fixture is test-only", () => {
	assert.equal(production.loadOperationalAuthorityHandoverClosed.length, 0);
	assert.deepEqual(Object.keys(production).sort(), [
		"claimOperationalAuthorityHandoverClosed",
		"inspectOperationalAuthorityHandoverClosed",
		"loadOperationalAuthorityHandoverClosed",
	]);
	assert.deepEqual(operationalAuthorityHandoverLoaderProductionIdentity(), {
		credentialDirectory:
			"/run/credentials/posta-coordinator-recovery-staging-v2-materialize.service",
		credentialName,
		unit: "posta-coordinator-recovery-staging-v2-materialize.service",
	});
	assert.throws(() => loadOperationalAuthorityHandoverClosed());
	const before = process.env.POSTA_TEST_SLICE;
	delete process.env.POSTA_TEST_SLICE;
	try {
		assert.throws(() =>
			prepareOperationalAuthorityHandoverLoaderFixture({
				credentialDirectory: "/tmp/unavailable",
			}),
		);
	} finally {
		process.env.POSTA_TEST_SLICE = before;
	}
});
