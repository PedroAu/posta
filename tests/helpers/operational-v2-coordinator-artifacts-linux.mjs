import { loadOperationalV2CoordinatorArtifacts } from "../../server/intake/operational-v2-coordinator-artifact-loader.mjs";
import { assertOperationalV2UnifiedWitnessBindings } from "../../server/intake/operational-v2-unified-witness-bindings.mjs";

const unavailable = () => new Error("coordinator v2 artifact fixture unavailable");

try {
	const snapshot = loadOperationalV2CoordinatorArtifacts();
	for (const name of [
		"authorityCurrent",
		"production",
		"clean",
		"admission",
		"ack",
		"deletePermitted",
		"send",
		"productionReady",
	])
		if (snapshot[name] !== false) throw unavailable();
	if (
		!Object.isFrozen(snapshot) ||
		!Object.isFrozen(snapshot.anchor) ||
		!Object.isFrozen(snapshot.anchor.table) ||
		!snapshot.main?.plan ||
		!snapshot.dlq?.plan
	)
		throw unavailable();
	let unbranded = false;
	try {
		assertOperationalV2UnifiedWitnessBindings(snapshot);
	} catch {
		unbranded = true;
	}
	if (!unbranded) throw unavailable();
	process.stdout.write("POSTA_COORDINATOR_V2_ARTIFACTS_OK\n");
} catch {
	process.exitCode = 70;
}
