import { resolveOperationalSupervisorMode } from "./operational-supervisor-scope.mjs";
import { executeOperationalMainOperation } from "./operational-main-coordinator-context-engine.mjs";

// This startup branch reconciles the authenticated last committed operation.
// It does not infer cancellation, install a barrier or promote a generation.
export async function runOperationalCoordinatorRecovery(context, supervisor) {
	const mode = await resolveOperationalSupervisorMode(supervisor, context);
	if (mode.mode !== "recovery")
		throw new Error("operational recovery unavailable");
	const result = await executeOperationalMainOperation(
		context,
		supervisor,
		"reconcile-committed",
		{},
	);
	if (result.reconciled !== true)
		throw new Error("operational recovery unavailable");
	return Object.freeze({
		operation: "reconcile-committed",
		reconciled: true,
		clean: false,
		admission: false,
		send: false,
	});
}
