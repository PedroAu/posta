import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { SQSClient } from "@aws-sdk/client-sqs";
import createOperationalPreservingSqsSourceEngine, {
	operationalPreservingSqsAnchorProtocol,
} from "../../server/intake/operational-preserving-sqs-source-engine.mjs";
import { singleAttemptRetryStrategy } from "../../server/intake/single-attempt-retry.mjs";

export function operationalPreservingSqsAnchor() {
	const account = "123456789012";
	const region = "us-east-2";
	const name = "posta-event-direct-queue-fixture";
	return Object.freeze({
		account,
		createdTimestamp: "1796140800",
		kmsKeyArn: `arn:aws:kms:${region}:${account}:key/12345678-1234-1234-1234-123456789abc`,
		name,
		protocol: operationalPreservingSqsAnchorProtocol,
		queueArn: `arn:aws:sqs:${region}:${account}:${name}`,
		queueUrl: `https://sqs.${region}.amazonaws.com/${account}/${name}`,
		region,
		retentionSeconds: "1209600",
		version: 1,
	});
}

function response(body, statusCode = 200) {
	return {
		response: {
			statusCode,
			headers: { "content-type": "application/x-amz-json-1.0" },
			body: Readable.from([JSON.stringify(body)]),
		},
	};
}

export function createOperationalPreservingSqsSourceFixture({
	anchor = operationalPreservingSqsAnchor(),
	bodies = [],
	driftAfterReceive = false,
	drainTimeoutMs = 100,
	holdReceive = false,
	invalidHttpStatus = false,
	neverResolve = false,
} = {}) {
	const queue = [...bodies];
	const actions = [];
	const hosts = [];
	let receiveSeen = false;
	let releaseReceive;
	let destroyed = 0;
	const handler = Object.freeze({
		async handle(request) {
			const action = request.headers["x-amz-target"];
			actions.push(action);
			hosts.push(request.hostname);
			if (action === "AmazonSQS.GetQueueAttributes") {
				return response({
					Attributes: {
						QueueArn:
							driftAfterReceive && receiveSeen
								? `${anchor.queueArn}-drift`
								: anchor.queueArn,
						CreatedTimestamp: anchor.createdTimestamp,
						KmsMasterKeyId: anchor.kmsKeyArn,
						MessageRetentionPeriod: anchor.retentionSeconds,
					},
				});
			}
			if (action !== "AmazonSQS.ReceiveMessage") {
				throw new Error("fixture action unavailable");
			}
			receiveSeen = true;
			if (holdReceive) {
				await new Promise((resolve) => {
					releaseReceive = resolve;
				});
			}
			if (neverResolve) await new Promise(() => {});
			const body = queue.shift();
			return response(
				{
					Messages:
						body === undefined
							? []
							: [
									{
										Body: body,
										MD5OfBody: createHash("md5").update(body).digest("hex"),
										ReceiptHandle: "fixture-private-receipt",
									},
								],
				},
				invalidHttpStatus ? 500 : 200,
			);
		},
		destroy() {
			destroyed += 1;
		},
	});
	const client = new SQSClient({
		region: anchor.region,
		endpoint: `https://sqs.${anchor.region}.amazonaws.com`,
		useQueueUrlAsEndpoint: false,
		ignoreConfiguredEndpointUrls: true,
		maxAttempts: 1,
		retryStrategy: singleAttemptRetryStrategy,
		credentials: {
			accessKeyId: "fixture",
			secretAccessKey: "fixture",
		},
		requestHandler: handler,
	});
	let runtimeAllowed = true;
	const source = createOperationalPreservingSqsSourceEngine({
		anchor,
		client,
		drainTimeoutMs,
		destroy: () => client.destroy(),
		runtimeGuard: () =>
			process.env.NODE_ENV === "test" && runtimeAllowed === true,
		timeoutMs: 2_000,
	});
	return Object.freeze({
		source,
		releaseReceive() {
			releaseReceive?.();
			releaseReceive = undefined;
		},
		driftRuntime() {
			runtimeAllowed = false;
		},
		status() {
			return Object.freeze({
				actions: Object.freeze([...actions]),
				hosts: Object.freeze([...hosts]),
				destroyed,
			});
		},
	});
}
