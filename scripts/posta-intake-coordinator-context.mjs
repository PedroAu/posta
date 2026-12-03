import { loadProviderDiagnosticsMaterial } from "../server/intake/operational-provider-diagnostics-material.mjs";
import { loadProviderDiagnosticsCoordinatorChannel, closeProviderDiagnosticsChannel,
  refreshProviderDiagnostics } from "../server/intake/operational-provider-diagnostics-channel.mjs";
import { assertOperationalMainProviderConfig } from "../server/intake/operational-main-coordinator-context-engine.mjs";
import { loadOperationalMainCoordinatorContext } from "../server/intake/operational-main-coordinator-context.mjs";
import {
	loadOperationalDomainCoordinatorChannel,
	closeOperationalDomainChannel,
} from "../server/intake/operational-domain-channel.mjs";
import { runOperationalDomainRequests } from "../server/intake/operational-domain-coordinator.mjs";
import {
	loadOperationalSupervisorSession,
	closeOperationalSupervisorSession,
	resolveOperationalSupervisorMode,
} from "../server/intake/operational-supervisor-scope.mjs";
import { runOperationalCoordinatorRecovery } from "../server/intake/operational-coordinator-recovery.mjs";
import { loadOperationalV2CoordinatorWitnessSession } from "../server/intake/operational-v2-coordinator-witness-session.mjs";
import {
	consumeOperationalWritableCoordinatorContext,
	loadOperationalWritableCoordinatorContext,
} from "../server/intake/operational-writable-coordinator-context.mjs";
import {
	closeOperationalV2DispatchChannel,
	createOperationalV2DispatchClient,
	loadOperationalV2DispatchChannel,
} from "../server/intake/operational-v2-dispatch-client.mjs";

let context;
let mainContext;
let supervisorSession;
let authorityChannel;
let authorityClient;
let witnessSession;
let domainChannel;
let diagnosticsChannel;
let diagnosticsConfig;
let domainLoop;
let stopping = false;
let finish;
let closingWitness;
const stopped = new Promise((resolve) => {
	finish = resolve;
});
const stop = () => {
	stopping = true;
	if (domainChannel) closeOperationalDomainChannel(domainChannel);
    if (diagnosticsChannel) closeProviderDiagnosticsChannel(diagnosticsChannel);
	if (supervisorSession) closeOperationalSupervisorSession(supervisorSession);
	closingWitness ??= witnessSession?.close();
	closingWitness?.catch(() => {
		process.exitCode = 1;
	});
	finish();
};
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
const keepAlive = setInterval(() => {}, 60_000);
try {
	authorityChannel = loadOperationalV2DispatchChannel();
	witnessSession = loadOperationalV2CoordinatorWitnessSession();
	const bindings = await witnessSession.resolveBindings();
	authorityClient = createOperationalV2DispatchClient({
		bindings,
		verifiedHandover: witnessSession.artifacts.verifiedHandover,
		channel: authorityChannel,
	});
	if (stopping) throw new Error("coordinator stopped during initialization");
	context = consumeOperationalWritableCoordinatorContext(
		await loadOperationalWritableCoordinatorContext(),
	);
	if (stopping) throw new Error("coordinator stopped during initialization");
	const state = context.status();
	if (
		state.writableSpoolPinned !== true ||
		state.journalValidationObserved !== true ||
		state.journalVerified !== false ||
		state.sqliteWriteBarrierHeld !== false ||
		state.clean !== false ||
		state.admission !== false ||
		state.ack !== false ||
		state.deletePermitted !== false ||
		state.send !== false ||
		state.productionReady !== false
	)
		throw new Error("operational writable coordinator context unavailable");
	mainContext = await loadOperationalMainCoordinatorContext(authorityClient);
	if (stopping) throw new Error("coordinator stopped during initialization");
	supervisorSession = loadOperationalSupervisorSession();
	const supervisorMode = await resolveOperationalSupervisorMode(
		supervisorSession,
		mainContext,
	);
	if (supervisorMode.mode !== "recovery" && mainContext.status().recoveryRequired) throw new Error("main requires contained recovery");
	if (supervisorMode.mode === "recovery") {
		const result = await runOperationalCoordinatorRecovery(
			mainContext,
			supervisorSession,
		);
		process.stdout.write(
			`${JSON.stringify({ coordinatorRecovery: result })}\n`,
		);
	} else if (mainContext.status().domainOperationsConfigured) {
        if (supervisorMode.providerDiagnosticsConfigured) {
            const material = loadProviderDiagnosticsMaterial();
            const config = assertOperationalMainProviderConfig(mainContext, material.config);
            diagnosticsConfig = config;
            diagnosticsChannel = loadProviderDiagnosticsCoordinatorChannel(config);
            const observation = await refreshProviderDiagnostics(diagnosticsChannel);
            process.stdout.write(`${JSON.stringify({providerDiagnostics:{ready:observation.ready, reason:observation.reason}})}\n`);
        }
		domainChannel = loadOperationalDomainCoordinatorChannel();
		domainLoop = runOperationalDomainRequests(
			domainChannel,
			mainContext,
			supervisorSession,
            diagnosticsChannel ? {channel:diagnosticsChannel,config:diagnosticsConfig} : undefined,
		);
		await Promise.race([stopped, domainLoop]);
	} else await stopped;
} catch {
	process.exitCode = 1;
} finally {
	clearInterval(keepAlive);
	process.removeListener("SIGTERM", stop);
	process.removeListener("SIGINT", stop);
	if (domainChannel) closeOperationalDomainChannel(domainChannel);
    if (diagnosticsChannel) closeProviderDiagnosticsChannel(diagnosticsChannel);
	if (domainLoop) await domainLoop.catch(() => {});
	try {
		try {
			if (supervisorSession)
				closeOperationalSupervisorSession(supervisorSession);
		} finally {
			try {
				mainContext?.close();
			} finally {
				context?.close();
			}
		}
	} finally {
		try {
			await (closingWitness ?? witnessSession?.close());
		} finally {
			if (authorityClient) await authorityClient.closeAndWait();
			else if (authorityChannel)
				await closeOperationalV2DispatchChannel(authorityChannel);
		}
	}
}
