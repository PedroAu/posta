import { types } from "node:util";
import {
	GetQueueAttributesCommand,
	ReceiveMessageCommand,
	SQSClient,
} from "@aws-sdk/client-sqs";
import { capturePlainData } from "../plain-data.mjs";
import { singleAttemptRetryStrategy } from "./single-attempt-retry.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const PROTOCOL = "POSTA_OPERATIONAL_PRESERVING_SQS_ANCHOR_V1";
const RETENTION_SECONDS = "1209600";
const MAX_BODY_BYTES = 262_144;
const anchorFields = Object.freeze([
	"account",
	"createdTimestamp",
	"kmsKeyArn",
	"name",
	"protocol",
	"queueArn",
	"queueUrl",
	"region",
	"retentionSeconds",
	"version",
]);
const falseGates = Object.freeze({
	iamPrincipalVerified: false,
	credentialSourceVerified: false,
	physicalTableBound: false,
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	recoveryPermitted: false,
	activationPermitted: false,
	clean: false,
	admission: false,
	httpAcknowledgementPermitted: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	production: false,
	productionReady: false,
});

const unavailable = () =>
	new Error("operational preserving SQS source unavailable");

function canonical(value) {
	return `${JSON.stringify(value)}\n`;
}

export function parseOperationalPreservingSqsAnchor(bytes) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16_384) {
		throw unavailable();
	}
	let parsed;
	try {
		parsed = parseStrictJson(bytes, { maxBytes: 16_384, maxDepth: 2 });
	} catch {
		throw unavailable();
	}
	if (
		!parsed ||
		types.isProxy(parsed) ||
		Object.getPrototypeOf(parsed) !== Object.prototype ||
		Reflect.ownKeys(parsed).length !== anchorFields.length ||
		Object.keys(parsed).some((field, index) => field !== anchorFields[index]) ||
		parsed.version !== 1 ||
		parsed.protocol !== PROTOCOL ||
		typeof parsed.account !== "string" ||
		!/^[0-9]{12}$/.test(parsed.account) ||
		typeof parsed.region !== "string" ||
		!/^[a-z]{2}(?:-gov)?-[a-z]+-[1-9]$/.test(parsed.region) ||
		typeof parsed.name !== "string" ||
		!/^[A-Za-z0-9_-]{1,80}$/.test(parsed.name) ||
		parsed.name.endsWith(".fifo") ||
		typeof parsed.createdTimestamp !== "string" ||
		!/^[1-9][0-9]{0,11}$/.test(parsed.createdTimestamp) ||
		parsed.retentionSeconds !== RETENTION_SECONDS ||
		typeof parsed.kmsKeyArn !== "string" ||
		!new RegExp(
			`^arn:aws:kms:${parsed.region}:${parsed.account}:key/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`,
		).test(parsed.kmsKeyArn)
	) {
		throw unavailable();
	}
	const expectedUrl = `https://sqs.${parsed.region}.amazonaws.com/${parsed.account}/${parsed.name}`;
	const expectedArn = `arn:aws:sqs:${parsed.region}:${parsed.account}:${parsed.name}`;
	if (
		parsed.queueUrl !== expectedUrl ||
		parsed.queueArn !== expectedArn ||
		Buffer.from(canonical(parsed), "utf8").compare(bytes) !== 0
	) {
		throw unavailable();
	}
	return Object.freeze({ ...parsed });
}

function captureAnchor(value) {
	let anchor;
	try {
		anchor = capturePlainData(value, anchorFields);
	} catch {
		throw unavailable();
	}
	if (Reflect.ownKeys(anchor).length !== anchorFields.length)
		throw unavailable();
	return parseOperationalPreservingSqsAnchor(
		Buffer.from(canonical(anchor), "utf8"),
	);
}

function exactOptions(value) {
	let options;
	try {
		options = capturePlainData(value, [
			"maxNumberOfMessages",
			"visibilityTimeout",
			"waitTimeSeconds",
		]);
	} catch {
		throw unavailable();
	}
	if (
		Reflect.ownKeys(options).length !== 3 ||
		options.maxNumberOfMessages !== 1 ||
		options.waitTimeSeconds !== 0 ||
		options.visibilityTimeout !== 30
	) {
		throw unavailable();
	}
}

const messageFields = new Set([
	"Attributes",
	"Body",
	"MD5OfBody",
	"MD5OfMessageAttributes",
	"MessageAttributes",
	"MessageId",
	"ReceiptHandle",
]);

export function assertOperationalSqsSdkResponse(response) {
	if (
		!response ||
		types.isProxy(response) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(response))
	) {
		throw unavailable();
	}
	const descriptors = Object.getOwnPropertyDescriptors(response);
	if (
		Reflect.ownKeys(descriptors).some(
			(key) => typeof key !== "string" || !("value" in descriptors[key]),
		) ||
		!Object.hasOwn(descriptors, "$metadata")
	) {
		throw unavailable();
	}
	const metadata = descriptors.$metadata.value;
	if (
		!metadata ||
		types.isProxy(metadata) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(metadata))
	) {
		throw unavailable();
	}
	const metadataDescriptors = Object.getOwnPropertyDescriptors(metadata);
	if (
		!Object.hasOwn(metadataDescriptors, "httpStatusCode") ||
		Reflect.ownKeys(metadataDescriptors).some(
			(key) =>
				typeof key !== "string" || !("value" in metadataDescriptors[key]),
		) ||
		metadataDescriptors.httpStatusCode.value !== 200
	) {
		throw unavailable();
	}
	return descriptors;
}

export function readOperationalSqsAttributes(response) {
	const responseDescriptors = assertOperationalSqsSdkResponse(response);
	if (!Object.hasOwn(responseDescriptors, "Attributes")) throw unavailable();
	const attributes = responseDescriptors.Attributes.value;
	if (
		!attributes ||
		types.isProxy(attributes) ||
		![Object.prototype, null].includes(Object.getPrototypeOf(attributes))
	) {
		throw unavailable();
	}
	const descriptors = Object.getOwnPropertyDescriptors(attributes);
	const fields = [
		"CreatedTimestamp",
		"KmsMasterKeyId",
		"MessageRetentionPeriod",
		"QueueArn",
	];
	if (
		Reflect.ownKeys(descriptors).length !== fields.length ||
		fields.some(
			(field) =>
				!Object.hasOwn(descriptors, field) ||
				!("value" in descriptors[field]) ||
				typeof descriptors[field].value !== "string",
		)
	) {
		throw unavailable();
	}
	return Object.freeze(
		Object.fromEntries(
			fields.map((field) => [field, descriptors[field].value]),
		),
	);
}

export function projectOperationalPreservingSqsMessages(response) {
	const responseDescriptors = assertOperationalSqsSdkResponse(response);
	if (
		Reflect.ownKeys(responseDescriptors).some(
			(key) =>
				typeof key !== "string" || !["$metadata", "Messages"].includes(key),
		)
	) {
		throw unavailable();
	}
	const messages = responseDescriptors.Messages?.value ?? [];
	if (
		!Array.isArray(messages) ||
		types.isProxy(messages) ||
		messages.length > 1
	) {
		throw unavailable();
	}
	const arrayDescriptors = Object.getOwnPropertyDescriptors(messages);
	if (
		Reflect.ownKeys(arrayDescriptors).length !== messages.length + 1 ||
		arrayDescriptors.length?.value !== messages.length
	) {
		throw unavailable();
	}
	const projected = [];
	for (let index = 0; index < messages.length; index += 1) {
		const entry = arrayDescriptors[String(index)];
		if (!entry || !("value" in entry)) throw unavailable();
		const message = entry.value;
		if (
			!message ||
			types.isProxy(message) ||
			![Object.prototype, null].includes(Object.getPrototypeOf(message))
		) {
			throw unavailable();
		}
		const descriptors = Object.getOwnPropertyDescriptors(message);
		if (
			!Object.hasOwn(descriptors, "Body") ||
			!("value" in descriptors.Body) ||
			Reflect.ownKeys(descriptors).some(
				(key) =>
					typeof key !== "string" ||
					!messageFields.has(key) ||
					!("value" in descriptors[key]),
			)
		) {
			throw unavailable();
		}
		const body = descriptors.Body.value;
		if (
			typeof body !== "string" ||
			Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES
		) {
			throw unavailable();
		}
		projected.push(Object.freeze({ Body: body }));
	}
	return Object.freeze(projected);
}

// Internal engine. The production facade owns construction and supplies a
// fixed runtime guard. Tests exercise it only with an in-memory SDK handler;
// this constructor is not re-exported by the production facade.
export default function createOperationalPreservingSqsSourceEngine(input) {
	let captured;
	try {
		captured = capturePlainData(input, [
			"anchor",
			"client",
			"drainTimeoutMs",
			"destroy",
			"runtimeGuard",
			"timeoutMs",
		]);
	} catch {
		throw unavailable();
	}
	if (
		Reflect.ownKeys(captured).length !== 6 ||
		!(captured.client instanceof SQSClient) ||
		typeof captured.client.send !== "function" ||
		typeof captured.destroy !== "function" ||
		typeof captured.runtimeGuard !== "function" ||
		!Number.isSafeInteger(captured.timeoutMs) ||
		captured.timeoutMs < 100 ||
		captured.timeoutMs > 30_000 ||
		!Number.isSafeInteger(captured.drainTimeoutMs) ||
		captured.drainTimeoutMs < 50 ||
		captured.drainTimeoutMs > 30_000
	) {
		throw unavailable();
	}
	const anchor = captureAnchor(captured.anchor);
	const client = captured.client;
	const runtimeGuard = captured.runtimeGuard;
	const timeoutMs = captured.timeoutMs;
	const drainTimeoutMs = captured.drainTimeoutMs;
	let phase = "IDLE";
	let closed = false;
	let uncertain = false;
	let activeController;
	let active;
	let closing;
	let terminalSnapshot;
	let drainPending = false;
	let destroyed = false;
	const pendingRequests = new Set();

	function destroyOnce() {
		if (destroyed) return;
		captured.destroy();
		destroyed = true;
	}

	function closeSnapshot() {
		return Object.freeze({
			closed: true,
			uncertain,
			drainPending,
			clientRetained: !destroyed,
			reconciliationRequired: true,
			sourceCoverageVerified: false,
			...falseGates,
		});
	}

	function assertRuntime() {
		let allowed = false;
		try {
			allowed = runtimeGuard() === true;
		} catch {
			allowed = false;
		}
		if (!allowed) {
			uncertain = true;
			throw unavailable();
		}
	}

	async function send(command) {
		assertRuntime();
		if (closed) throw unavailable();
		const controller = new AbortController();
		activeController = controller;
		let timeout;
		let abortListener;
		const request = Promise.resolve().then(async () => {
			if (
				(await client.config.maxAttempts()) !== 1 ||
				(await client.config.retryStrategy()) !== singleAttemptRetryStrategy
			) {
				throw unavailable();
			}
			assertRuntime();
			if (closed || controller.signal.aborted) throw unavailable();
			return client.send(command, { abortSignal: controller.signal });
		});
		pendingRequests.add(request);
		request.then(
			() => pendingRequests.delete(request),
			() => pendingRequests.delete(request),
		);
		try {
			const response = await Promise.race([
				request,
				new Promise((_, reject) => {
					abortListener = () => reject(unavailable());
					controller.signal.addEventListener("abort", abortListener, {
						once: true,
					});
				}),
				new Promise((_, reject) => {
					timeout = setTimeout(() => {
						controller.abort();
						reject(unavailable());
					}, timeoutMs);
				}),
			]);
			assertRuntime();
			if (closed) throw unavailable();
			assertOperationalSqsSdkResponse(response);
			return response;
		} finally {
			clearTimeout(timeout);
			if (abortListener) {
				controller.signal.removeEventListener("abort", abortListener);
			}
			if (activeController === controller) activeController = undefined;
		}
	}

	async function inspect() {
		const result = await send(
			new GetQueueAttributesCommand({
				QueueUrl: anchor.queueUrl,
				AttributeNames: [
					"QueueArn",
					"CreatedTimestamp",
					"KmsMasterKeyId",
					"MessageRetentionPeriod",
				],
			}),
		);
		const attributes = readOperationalSqsAttributes(result);
		if (
			!attributes ||
			attributes.QueueArn !== anchor.queueArn ||
			attributes.CreatedTimestamp !== anchor.createdTimestamp ||
			attributes.KmsMasterKeyId !== anchor.kmsKeyArn ||
			attributes.MessageRetentionPeriod !== anchor.retentionSeconds
		) {
			throw unavailable();
		}
	}

	return Object.freeze({
		receive(options) {
			assertRuntime();
			if (closed || uncertain || active || phase !== "IDLE") {
				throw unavailable();
			}
			exactOptions(options);
			phase = "INSPECTING_BEFORE";
			active = (async () => {
				try {
					await inspect();
					phase = "RECEIVING";
					const response = await send(
						new ReceiveMessageCommand({
							QueueUrl: anchor.queueUrl,
							MaxNumberOfMessages: 1,
							WaitTimeSeconds: 0,
							VisibilityTimeout: 30,
						}),
					);
					phase = "INSPECTING_AFTER";
					await inspect();
					assertRuntime();
					if (closed) throw unavailable();
					const messages = projectOperationalPreservingSqsMessages(response);
					phase = "IDLE";
					return Object.freeze({ Messages: messages });
				} catch {
					uncertain = true;
					phase = "RECONCILIATION_REQUIRED";
					throw new Error(
						"operational preserving SQS source requires reconciliation",
					);
				} finally {
					active = undefined;
				}
			})();
			return active;
		},
		closeAndWait() {
			if (terminalSnapshot) return Promise.resolve(terminalSnapshot);
			if (closing) return closing;
			const interrupted = Boolean(active);
			closed = true;
			phase = "STOPPING";
			drainPending = interrupted || pendingRequests.size > 0;
			activeController?.abort();
			const drain = (async () => {
				const [work] = await Promise.allSettled([active ?? Promise.resolve()]);
				while (pendingRequests.size > 0) {
					await Promise.allSettled([...pendingRequests]);
				}
				uncertain ||= interrupted || work.status === "rejected";
				drainPending = false;
				try {
					destroyOnce();
				} catch {
					uncertain = true;
				}
				phase = "CLOSED";
				terminalSnapshot = closeSnapshot();
			})();
			closing = (async () => {
				let timer;
				try {
					const outcome = await Promise.race([
						drain.then(() => "drained"),
						new Promise((resolve) => {
							timer = setTimeout(() => resolve("timeout"), drainTimeoutMs);
						}),
					]);
					if (outcome === "timeout") {
						uncertain = true;
						drainPending = true;
						phase = "DRAIN_PENDING";
					} else if (terminalSnapshot) {
						return terminalSnapshot;
					}
				} finally {
					clearTimeout(timer);
				}
				return closeSnapshot();
			})();
			return closing;
		},
		status() {
			if (terminalSnapshot) {
				return Object.freeze({ phase, ...terminalSnapshot });
			}
			try {
				assertRuntime();
			} catch {
				uncertain = true;
			}
			return Object.freeze({
				phase,
				closed,
				uncertain,
				drainPending,
				clientRetained: closed && !destroyed,
				reconciliationRequired: true,
				sourceCoverageVerified: false,
				...falseGates,
			});
		},
	});
}

export const operationalPreservingSqsAnchorProtocol = PROTOCOL;
