// Unforgeable in-process marker for the Cloudflare operational witness path.
// This is a composition boundary, not an authorization mechanism: Access,
// deployment policy and the signed administrative state remain mandatory.
const modes = new WeakSet();

function activeEnvironment() {
	return process.env.NODE_ENV === "production" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME;
}

export function createOperationalAdministrativeWitnessMode(env) {
	if (!activeEnvironment() || !env || typeof env !== "object" ||
		env.POSTA_WITNESS_MODE !== "operational") {
		throw new Error("operational witness mode unavailable");
	}
	const mode = Object.freeze(Object.create(null));
	modes.add(mode);
	return mode;
}

export function isOperationalAdministrativeWitnessMode(value) {
	return activeEnvironment() && modes.has(value);
}
