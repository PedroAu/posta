import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const materializer = readFileSync(
	"server/intake/operational-recovery-staging-materializer.mjs",
	"utf8",
);
const entrypoint = readFileSync(
	"scripts/posta-coordinator-recovery-staging-v2-materialize.mjs",
	"utf8",
);
const unit = readFileSync(
	"infra/aws/candidates/paired/posta-coordinator-recovery-staging-v2-materialize.service",
	"utf8",
);

test("materializer composes one handover into the pinned journal and physical stager", async () => {
	assert.match(materializer, /loadOperationalAuthorityHandoverClosed\(\)/);
	assert.match(
		materializer,
		/openOperationalAuthorityHandoverForStagingGuarded/,
	);
	assert.match(materializer, /consumeOperationalAuthorityHandoverStagingGuard/);
	assert.match(
		materializer,
		/prepareOperationalRecoveryJournalSealV2FromPinnedCredentials/,
	);
	assert.doesNotMatch(materializer, /loadOperationalRecoveryJournalSealV2\(/);
	assert.match(materializer, /stageOperationalRecoveryV2/);
	assert.match(
		materializer,
		/installOperationalRecoveryStagingReferenceCandidate/,
	);
	assert.doesNotMatch(materializer, /console\.|process\.stdout|JSON\.parse\(/);
	assert.match(entrypoint, /materializeOperationalRecoveryStagingV2\(\)/);
	assert.doesNotMatch(entrypoint, /console\.|process\.stdout/);
	const surface = await import(
		"../server/intake/operational-recovery-staging-materializer.mjs"
	);
	assert.deepEqual(Object.keys(surface), [
		"materializeOperationalRecoveryStagingV2",
	]);
	assert.equal(surface.materializeOperationalRecoveryStagingV2.length, 0);
});

test("materializer unit is manual, unprivileged, networkless and credential-complete", () => {
	assert.match(unit, /^User=posta-recovery$/m);
	assert.match(unit, /^Group=posta-recovery$/m);
	assert.match(unit, /^PrivateNetwork=yes$/m);
	assert.match(unit, /^RestrictAddressFamilies=AF_UNIX$/m);
	assert.match(unit, /^NoNewPrivileges=yes$/m);
	assert.match(unit, /^CapabilityBoundingSet=$/m);
	assert.doesNotMatch(unit, /^\[Install\]$/m);
	assert.doesNotMatch(unit, /SEND_ENABLED=1|TEST_SEND_ENABLED=1/);
	assert.match(unit, /posta-recovery-archive-handoff-ref/);
	assert.match(unit, /posta-recovery-replay-handoff-ref/);
	assert.match(unit, /posta-recovery-authority-handover-v2/);
	assert.match(unit, /posta-recovery-journal-manifest-v2/);
	assert.match(
		unit,
		/LoadCredentialEncrypted=posta-recovery-journal-keyring-v2/,
	);
	assert.match(
		unit,
		/ReadWritePaths=\/var\/lib\/posta-recovery\/staged-v2 \/var\/lib\/posta-recovery\/staging-reference-candidate-v2/,
	);
	assert.doesNotMatch(unit, /ReadWritePaths=.*\/etc\/posta/);
	assert.match(unit, /InaccessiblePaths=.*-\/etc\/posta\/recovery/);
	assert.doesNotMatch(unit, /AWS_ACCESS_KEY_ID=/);
});

test("materializer source keeps every operational gate closed", () => {
	for (const gate of [
		"authorityCurrent",
		"recoveryValidated",
		"recoveryPermitted",
		"activationPermitted",
		"admission",
		"ack",
		"deletePermitted",
		"retryPermitted",
		"send",
		"production",
		"productionReady",
	]) {
		assert.match(materializer, new RegExp(`"${gate}"`));
		assert.match(entrypoint, new RegExp(`${gate} !== false`));
	}
});
