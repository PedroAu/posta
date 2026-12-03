import assert from "node:assert/strict";
import {
	chmodSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	installOperationalRecoveryStagingReferenceCandidate,
	installOperationalRecoveryStagingReferenceCandidateFixture,
	operationalRecoveryStagingReferenceCandidateIdentity,
} from "../server/intake/operational-recovery-staging-reference-candidate.mjs";

process.env.POSTA_TEST_SLICE = "1";
process.env.NODE_ENV = "test";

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
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-staging-ref-candidate-")),
	);
	chmodSync(root, 0o700);
	return root;
}

test("candidate reference is durable, private and idempotent only for identical bytes", () => {
	const root = fixture();
	try {
		const bytes = reference();
		assert.deepEqual(
			installOperationalRecoveryStagingReferenceCandidateFixture({
				root,
				referenceBytes: bytes,
			}),
			{ installed: true, idempotent: false },
		);
		assert.deepEqual(readdirSync(root).sort(), [
			"pending.ref",
			"pending.sealed",
		]);
		assert.deepEqual(readFileSync(join(root, "pending.ref")), bytes);
		assert.deepEqual(
			installOperationalRecoveryStagingReferenceCandidateFixture({
				root,
				referenceBytes: bytes,
			}),
			{ installed: false, idempotent: true },
		);
		assert.throws(
			() =>
				installOperationalRecoveryStagingReferenceCandidateFixture({
					root,
					referenceBytes: reference({ sealedSha256: hex("d") }),
				}),
			/unavailable/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("candidate reference rejects non-canonical bytes, sidecars and insecure roots", () => {
	for (const setup of [
		(root) => writeFileSync(join(root, "sidecar"), "x"),
		(root) => chmodSync(root, 0o770),
	]) {
		const root = fixture();
		try {
			setup(root);
			assert.throws(
				() =>
					installOperationalRecoveryStagingReferenceCandidateFixture({
						root,
						referenceBytes: reference(),
					}),
				/unavailable/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}
	const root = fixture();
	try {
		assert.throws(
			() =>
				installOperationalRecoveryStagingReferenceCandidateFixture({
					root,
					referenceBytes: Buffer.from(
						JSON.stringify(JSON.parse(reference().toString())),
					),
				}),
			/unavailable/,
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("production candidate writer is fixed and rejects caller control", () => {
	assert.deepEqual(operationalRecoveryStagingReferenceCandidateIdentity(), {
		root: "/var/lib/posta-recovery/staging-reference-candidate-v2",
		credentialDirectory:
			"/run/credentials/posta-coordinator-recovery-staging-v2-materialize.service",
		referenceName: "pending.ref",
		sealName: "pending.sealed",
	});
	assert.equal(installOperationalRecoveryStagingReferenceCandidate.length, 1);
	assert.throws(
		() => installOperationalRecoveryStagingReferenceCandidate(reference()),
		/unavailable/,
	);
});
