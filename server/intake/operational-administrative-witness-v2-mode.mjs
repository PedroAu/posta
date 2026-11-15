// Unforgeable marker for the closed operational v2 witness composition. It is
// not authorization: Cloudflare Access and signed administrative commands are
// still mandatory at their respective boundaries.
const modes = new WeakMap();

function outsideLambda(environment) {
	return (
		environment.AWS_LAMBDA_FUNCTION_NAME === undefined &&
		environment.AWS_LAMBDA_RUNTIME_API === undefined &&
		environment.LAMBDA_TASK_ROOT === undefined
	);
}

function activeEnvironment(env) {
	return (
		process.env.NODE_ENV === "production" &&
		outsideLambda(process.env) &&
		env &&
		typeof env === "object" &&
		outsideLambda(env) &&
		env.POSTA_WITNESS_MODE === "operational-v2-closed" &&
		env.POSTA_FIXTURE_MODE === undefined &&
		env.POSTA_FIXTURE_RUNTIME === undefined
	);
}

export function createOperationalAdministrativeWitnessV2Mode(env) {
	if (!activeEnvironment(env))
		throw new Error("operational witness v2 mode unavailable");
	const mode = Object.freeze(Object.create(null));
	modes.set(mode, env);
	return mode;
}

export function isOperationalAdministrativeWitnessV2Mode(value) {
	return activeEnvironment(modes.get(value));
}
