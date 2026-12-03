// Test-only path adapter for the production zero-argument loader.
import { prepareProtectedRecoveryCandidateFixture } from "../../server/intake/operational-recovery-workspace-engine.mjs";

export function loadProtectedRecoveryCandidateFixture(config, access = {}) {
	if (
		!config ||
		Object.keys(config).sort().join(",") !==
			"credentialDirectory,sourceDirectory,workspaceRoot" ||
		!access ||
		Object.keys(access).some(
			(key) => !["groupReadable", "protectedGroup"].includes(key),
		)
	)
		throw new Error("fixture unavailable");
	const names = ["NODE_ENV", "POSTA_TEST_SLICE"];
	const before = Object.fromEntries(
		names.map((name) => [name, process.env[name]]),
	);
	Object.assign(process.env, {
		NODE_ENV: "test",
		POSTA_TEST_SLICE: "1",
	});
	try {
		return prepareProtectedRecoveryCandidateFixture(config, access);
	} finally {
		for (const name of names) {
			if (before[name] === undefined) delete process.env[name];
			else process.env[name] = before[name];
		}
	}
}
