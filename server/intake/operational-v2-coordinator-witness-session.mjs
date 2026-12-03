import { loadOperationalV2CoordinatorArtifacts } from "./operational-v2-coordinator-artifact-loader.mjs";
import { loadOperationalV2WitnessChannel } from "./operational-v2-witness-channel.mjs";
import { createOperationalV2HostSession } from "./operational-v2-bindings-capability.mjs";
const unavailable = () => new Error("coordinator witness session unavailable");
export function loadOperationalV2CoordinatorWitnessSession(...unexpected) {
	if (unexpected.length !== 0) throw unavailable();
	const artifacts = loadOperationalV2CoordinatorArtifacts();
	const channel = loadOperationalV2WitnessChannel();
	return createOperationalV2HostSession(artifacts, channel);
}

export function createOperationalV2CoordinatorWitnessSessionFixture(
	artifacts,
	channel,
	...unexpected
) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		unexpected.length !== 0
	)
		throw unavailable();
	return createOperationalV2HostSession(artifacts, channel);
}
