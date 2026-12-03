// Public production surface: fixed paths and no configurable callbacks.
import { loadOperationalClosedGenerationCapability } from "./operational-closed-generation-loader-engine.mjs";

export function loadOperationalClosedGeneration() {
	return loadOperationalClosedGenerationCapability();
}
