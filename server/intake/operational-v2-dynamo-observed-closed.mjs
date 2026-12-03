// Read-only observation for DynamoObservedClosed. It proves only that the
// pinned table description and both CLOSED administrative roots were visible
// in one transaction between two matching descriptions. It never binds the
// physical table and never observes the
// main head, DLQ queue state, fencing or recovery.
import {
	DynamoDBClient,
	TransactGetItemsCommand,
} from "@aws-sdk/client-dynamodb";
import {
	buildDlqRootObservation,
	parseDlqRootObservation,
	verifyDlqAdminBinding,
} from "./dlq-admin-root-protocol.mjs";
import {
	buildFreshnessRootObservation,
	parseFreshnessRootObservation,
	verifyFreshnessAdminBinding,
} from "./freshness-admin-root-protocol.mjs";
import {
	captureFreshnessTableAnchor,
	inspectFreshnessTable,
} from "./freshness-table-inspection.mjs";
import { assertOperationalV2UnifiedWitnessBindings } from "./operational-v2-unified-witness-bindings.mjs";
import { singleAttemptRetryStrategy } from "./single-attempt-retry.mjs";

const unavailable = () =>
	new Error("operational v2 Dynamo observation unavailable");
const account = "620444453976";
const region = "us-east-2";
const gates = Object.freeze({
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
});

function result(observed) {
	return Object.freeze({
		status: observed ? "DYNAMO_OBSERVED_CLOSED" : "UNCERTAIN",
		uncertain: !observed,
		tableDescriptionMatchedBeforeAndAfter: observed,
		physicalTableBound: false,
		administrativeRootsObserved: observed,
		mainHeadObserved: false,
		dlqQueueStateObserved: false,
		dlqReservationObserved: false,
		recoveryReady: false,
		...gates,
	});
}

function pins(bindings, kind, publicKeyPem) {
	const loaded = kind === "main" ? bindings.main : bindings.dlq;
	const binding = loaded.binding;
	return Object.freeze({
		publicKeyPem,
		rootVersion: binding.rootVersion,
		anchorDigest: loaded.expectedAnchorDigest,
		bindingDigest: loaded.expectedBindingDigest,
		installationId: binding.installationId,
		generationId: binding.generationId,
		epochId: binding.epochId,
		...(kind === "main"
			? { storeId: binding.storeId }
			: { sessionId: binding.sessionId }),
	});
}

async function timedSend(client, command, timeoutMs) {
	const controller = new AbortController();
	let timer;
	try {
		return await Promise.race([
			Promise.resolve().then(() =>
				client.send(command, { abortSignal: controller.signal }),
			),
			new Promise((_, reject) => {
				timer = setTimeout(() => {
					controller.abort();
					reject(unavailable());
				}, timeoutMs);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function validatedResponses(response) {
	if (
		!response ||
		typeof response !== "object" ||
		Array.isArray(response) ||
		response.$metadata?.httpStatusCode !== 200 ||
		!Array.isArray(response.Responses) ||
		response.Responses.length !== 8 ||
		Array.from({ length: 8 }, (_, index) => index).some(
			(index) => !Object.hasOwn(response.Responses, index),
		)
	)
		throw unavailable();
	return response.Responses;
}

function project(response, responses, start) {
	return {
		$metadata: response.$metadata,
		Responses: responses.slice(start, start + 4),
	};
}

/** Test seam for the read-only client; the result can never grant authority. */
export async function observeOperationalV2DynamoClosed(options) {
	const expected = [
		"client",
		"bindings",
		"mainBundleBytes",
		"dlqBundleBytes",
		"administrativePublicKeyPem",
		"timeoutMs",
	];
	if (
		!options ||
		typeof options !== "object" ||
		Array.isArray(options) ||
		Object.keys(options).sort().join(",") !== expected.sort().join(",") ||
		!options.client ||
		typeof options.client.send !== "function" ||
		!Number.isSafeInteger(options.timeoutMs) ||
		options.timeoutMs < 1 ||
		options.timeoutMs > 30_000
	)
		throw unavailable();
	const bindings = assertOperationalV2UnifiedWitnessBindings(options.bindings);
	const anchor = captureFreshnessTableAnchor(bindings.identity.table);
	if (anchor.account !== account || anchor.region !== region)
		throw unavailable();
	const main = verifyFreshnessAdminBinding(
		Buffer.from(options.mainBundleBytes),
		pins(bindings, "main", options.administrativePublicKeyPem),
	);
	const dlq = verifyDlqAdminBinding(
		Buffer.from(options.dlqBundleBytes),
		pins(bindings, "dlq", options.administrativePublicKeyPem),
	);
	const deadline = Date.now() + options.timeoutMs;
	const remaining = () => {
		const value = deadline - Date.now();
		if (!Number.isSafeInteger(value) || value < 1) throw unavailable();
		return value;
	};
	try {
		const before = await inspectFreshnessTable({
			client: options.client,
			anchor,
			timeoutMs: remaining(),
		});
		if (!before.matches) return result(false);
		const mainRequest = buildFreshnessRootObservation(main);
		const dlqRequest = buildDlqRootObservation(dlq);
		const response = await timedSend(
			options.client,
			new TransactGetItemsCommand({
				TransactItems: [
					...mainRequest.TransactItems,
					...dlqRequest.TransactItems,
				],
			}),
			remaining(),
		);
		const after = await inspectFreshnessTable({
			client: options.client,
			anchor,
			timeoutMs: remaining(),
		});
		if (!after.matches) return result(false);
		const responses = validatedResponses(response);
		const mainView = parseFreshnessRootObservation(
			main,
			project(response, responses, 0),
		);
		const dlqView = parseDlqRootObservation(
			dlq,
			project(response, responses, 4),
		);
		return result(
			mainView.status === "BINDING_VISIBLE" &&
				mainView.phase === "CLOSED" &&
				dlqView.status === "BINDING_VISIBLE" &&
				dlqView.phase === "CLOSED",
		);
	} catch {
		return result(false);
	}
}

export async function observeOperationalV2DynamoClosedInternally(options) {
	const client = new DynamoDBClient({
		region,
		maxAttempts: 1,
		retryStrategy: singleAttemptRetryStrategy,
		ignoreConfiguredEndpointUrls: true,
	});
	try {
		return await observeOperationalV2DynamoClosed({ ...options, client });
	} finally {
		client.destroy();
	}
}
