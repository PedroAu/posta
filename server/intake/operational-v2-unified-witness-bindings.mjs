// Lambda entrypoints retain their provenance boundary.
import { assertOperationalV2Bindings } from "./operational-v2-bindings-capability.mjs";
export { resolveOperationalV2UnifiedWitnessBindings } from "./operational-v2-bindings-capability.mjs";
export function assertOperationalV2UnifiedWitnessBindings(value) {
	return assertOperationalV2Bindings(value, "lambda");
}
