import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	operationalRecoveryStagingReferencePublisherIdentity,
	publishOperationalRecoveryStagingReference,
	publishOperationalRecoveryStagingReferenceFixture,
} from "../server/intake/operational-recovery-staging-reference-publisher.mjs";

process.env.NODE_ENV = "test";
process.env.POSTA_TEST_SLICE = "1";

const hex = (character) => character.repeat(64);
const reference = (overrides = {}) =>
	Buffer.from(
		`${JSON.stringify({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_STAGING_REFERENCE_CLOSED_V2",
			stagingId: "staging-v2-abcdef",
			archiveId: "archive-abcdef",
			workspaceId: "recovery-v2-abcdef",
			archiveHandoffSha256: hex("a"),
			replayFinalizedSha256: hex("b"),
			sealedSha256: hex("c"),
			...overrides,
		})}\n`,
	);

function fixture() {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posta-publisher-")));
	const sourceRoot = join(root, "candidate");
	const destinationRoot = join(root, "destination");
	mkdirSync(sourceRoot, { mode: 0o700 });
	mkdirSync(destinationRoot, { mode: 0o700 });
	const bytes = reference();
	const seal = Buffer.from(
		`${JSON.stringify({
			version: 1,
			protocol: "OPERATIONAL_RECOVERY_STAGING_PUBLICATION_CANDIDATE_V1",
			stagingId: "staging-v2-abcdef",
			referenceSha256: createHash("sha256").update(bytes).digest("hex"),
		})}\n`,
	);
	writeFileSync(join(sourceRoot, "pending.ref"), bytes, { mode: 0o400 });
	writeFileSync(join(sourceRoot, "pending.sealed"), seal, { mode: 0o400 });
	chmodSync(join(sourceRoot, "pending.ref"), 0o400);
	chmodSync(join(sourceRoot, "pending.sealed"), 0o400);
	chmodSync(sourceRoot, 0o700);
	return { root, sourceRoot, destinationRoot, bytes };
}

function close(fixture) {
	rmSync(fixture.root, { recursive: true, force: true });
}

test("publisher installs once without replacing and keeps the source candidate", () => {
	const f = fixture();
	try {
		const first = publishOperationalRecoveryStagingReferenceFixture({
			sourceRoot: f.sourceRoot,
			destinationRoot: f.destinationRoot,
		});
		assert.deepEqual(first, {
			installed: true,
			idempotent: false,
			reconciled: false,
			stagingId: "staging-v2-abcdef",
		});
		const target = join(f.destinationRoot, "posta-recovery-staging-ref.json");
		assert.deepEqual(readFileSync(target), f.bytes);
		assert.equal(lstatSync(target).mode & 0o777, 0o400);
		assert.deepEqual(readFileSync(join(f.sourceRoot, "pending.ref")), f.bytes);
		assert.equal(
			lstatSync(join(f.sourceRoot, "pending.sealed")).isFile(),
			true,
		);
		assert.deepEqual(
			publishOperationalRecoveryStagingReferenceFixture({
				sourceRoot: f.sourceRoot,
				destinationRoot: f.destinationRoot,
			}),
			{
				installed: false,
				idempotent: true,
				reconciled: false,
				stagingId: "staging-v2-abcdef",
			},
		);
	} finally {
		close(f);
	}
});

test("publisher rejects divergent target, partial candidates and tampered seals", () => {
	for (const mutate of [
		(f) =>
			writeFileSync(
				join(f.destinationRoot, "posta-recovery-staging-ref.json"),
				reference({ sealedSha256: hex("d") }),
				{ mode: 0o400 },
			),
		(f) => rmSync(join(f.sourceRoot, "pending.sealed")),
		(f) => {
			const path = join(f.sourceRoot, "pending.sealed");
			chmodSync(path, 0o600);
			const value = JSON.parse(readFileSync(path));
			value.referenceSha256 = hex("d");
			writeFileSync(path, `${JSON.stringify(value)}\n`);
			chmodSync(path, 0o400);
		},
	]) {
		const f = fixture();
		try {
			mutate(f);
			assert.throws(
				() =>
					publishOperationalRecoveryStagingReferenceFixture({
						sourceRoot: f.sourceRoot,
						destinationRoot: f.destinationRoot,
					}),
				/unavailable/,
			);
		} finally {
			close(f);
		}
	}
});

test("publisher reconciles a crash after the no-replace link", () => {
	const f = fixture();
	try {
		const temporary = join(
			f.destinationRoot,
			".posta-recovery-staging-ref.publish",
		);
		const target = join(f.destinationRoot, "posta-recovery-staging-ref.json");
		writeFileSync(temporary, f.bytes, { mode: 0o400 });
		chmodSync(temporary, 0o400);
		linkSync(temporary, target);
		assert.equal(lstatSync(target).nlink, 2);
		assert.deepEqual(
			publishOperationalRecoveryStagingReferenceFixture({
				sourceRoot: f.sourceRoot,
				destinationRoot: f.destinationRoot,
			}),
			{
				installed: true,
				idempotent: true,
				reconciled: true,
				stagingId: "staging-v2-abcdef",
			},
		);
		assert.equal(lstatSync(target).nlink, 1);
		assert.deepEqual(readFileSync(target), f.bytes);
	} finally {
		close(f);
	}
});

test("publisher reconciles a complete temp before link and rejects divergent temp", () => {
	const f = fixture();
	try {
		const temporary = join(
			f.destinationRoot,
			".posta-recovery-staging-ref.publish",
		);
		writeFileSync(temporary, f.bytes, { mode: 0o400 });
		chmodSync(temporary, 0o400);
		assert.deepEqual(
			publishOperationalRecoveryStagingReferenceFixture({
				sourceRoot: f.sourceRoot,
				destinationRoot: f.destinationRoot,
			}),
			{
				installed: true,
				idempotent: true,
				reconciled: true,
				stagingId: "staging-v2-abcdef",
			},
		);
		assert.equal(lstatSync(temporary, { throwIfNoEntry: false }), undefined);
		assert.deepEqual(
			readFileSync(join(f.destinationRoot, "posta-recovery-staging-ref.json")),
			f.bytes,
		);
	} finally {
		close(f);
	}
	const divergent = fixture();
	try {
		const temporary = join(
			divergent.destinationRoot,
			".posta-recovery-staging-ref.publish",
		);
		writeFileSync(temporary, reference({ sealedSha256: hex("d") }), {
			mode: 0o400,
		});
		chmodSync(temporary, 0o400);
		assert.throws(
			() =>
				publishOperationalRecoveryStagingReferenceFixture({
					sourceRoot: divergent.sourceRoot,
					destinationRoot: divergent.destinationRoot,
				}),
			/unavailable/,
		);
	} finally {
		close(divergent);
	}
});

test("production surface is zero-argument, fixed and closed outside systemd root", () => {
	assert.equal(publishOperationalRecoveryStagingReference.length, 0);
	assert.throws(() => publishOperationalRecoveryStagingReference({}));
	assert.deepEqual(operationalRecoveryStagingReferencePublisherIdentity(), {
		unit: "posta-coordinator-recovery-staging-v2-publish.service",
		sourceRoot: "/var/lib/posta-recovery/staging-reference-candidate-v2",
		destinationRoot: "/etc/posta/recovery",
		referenceName: "pending.ref",
		sealName: "pending.sealed",
		targetName: "posta-recovery-staging-ref.json",
		temporaryName: ".posta-recovery-staging-ref.publish",
	});
});
