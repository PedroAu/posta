import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const script = readFileSync(
	"scripts/posta-coordinator-recovery-staging-v2-publish.mjs",
	"utf8",
);
const unit = readFileSync(
	"infra/aws/candidates/paired/posta-coordinator-recovery-staging-v2-publish.service",
	"utf8",
);

test("publisher unit is manual root, networkless and isolated from provider/send", () => {
	assert.match(unit, /^User=root$/m);
	assert.match(unit, /^RemainAfterExit=yes$/m);
	assert.match(unit, /^Group=root$/m);
	assert.match(unit, /^PrivateNetwork=yes$/m);
	assert.match(unit, /^RestrictAddressFamilies=AF_UNIX$/m);
	assert.match(unit, /^NoNewPrivileges=yes$/m);
	assert.match(unit, /^CapabilityBoundingSet=CAP_DAC_READ_SEARCH$/m);
	assert.match(unit, /^AmbientCapabilities=CAP_DAC_READ_SEARCH$/m);
	assert.doesNotMatch(unit, /CAP_DAC_OVERRIDE|CAP_FOWNER|CAP_SYS_ADMIN/);
	assert.match(
		unit,
		/^ReadOnlyPaths=\/var\/lib\/posta-recovery\/staging-reference-candidate-v2$/m,
	);
	assert.match(unit, /^ReadWritePaths=\/etc\/posta\/recovery$/m);
	assert.doesNotMatch(unit, /^\[Install\]$/m);
	assert.doesNotMatch(
		unit,
		/^Conflicts=.*posta-coordinator-recovery-staging-v2-only\.service/m,
	);
	assert.doesNotMatch(
		unit,
		/LoadCredential|SEND_ENABLED=1|TEST_SEND_ENABLED=1/,
	);
	assert.match(unit, /UnsetEnvironment=.*SEND_ENABLED TEST_SEND_ENABLED/);
	assert.doesNotMatch(unit, /ExecStartPost|^ExecStart=.*staging-v2-only/m);
});

test("publisher entrypoint is silent and does not validate, clean or send", () => {
	assert.match(script, /publishOperationalRecoveryStagingReference\(\)/);
	assert.doesNotMatch(
		script,
		/console\.|stdout|unlink|rmSync|loadOperationalRecoveryStagingV2|send/,
	);
});
