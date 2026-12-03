// Explicit test-only adapter. Production imports the engine through the closed
// root and never receives environment controls or configurable paths.
import {
	prepareOperationalClosedRecoveryReplayInputsFixture,
	runOperationalClosedRecoveryReplay,
} from "../../server/intake/operational-closed-recovery-replay-engine.mjs";

export async function runOperationalClosedRecoveryReplayFixture(options) {
	const before = {
		NODE_ENV: process.env.NODE_ENV,
		POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	};
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	try {
		const inputsSession = prepareOperationalClosedRecoveryReplayInputsFixture(
			options?.inputs,
		);
		return await runOperationalClosedRecoveryReplay({
			replayWorkspace: options?.replayWorkspace,
			inputsSession,
			shouldStop: options?.shouldStop,
		});
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}
