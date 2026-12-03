import { prepareProtectedRecoveryReplayInputsFixture } from "../../server/intake/operational-recovery-replay-inputs-engine.mjs";

export function loadProtectedRecoveryReplayInputsFixture(directory) {
	const previous = {
		NODE_ENV: process.env.NODE_ENV,
		POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	};
	try {
		process.env.NODE_ENV = "test";
		process.env.POSTA_TEST_SLICE = "1";
		return prepareProtectedRecoveryReplayInputsFixture(directory);
	} finally {
		for (const [key, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}
