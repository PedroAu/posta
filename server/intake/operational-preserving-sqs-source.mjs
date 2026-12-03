import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
} from "node:fs";
import { SQSClient } from "@aws-sdk/client-sqs";
import { fromInstanceMetadata } from "@aws-sdk/credential-providers";
import createOperationalPreservingSqsSourceEngine, {
	parseOperationalPreservingSqsAnchor,
} from "./operational-preserving-sqs-source-engine.mjs";
import { singleAttemptRetryStrategy } from "./single-attempt-retry.mjs";

const UNIT = "posta-intake-sqs-source.service";
const CREDENTIAL = "posta-event-queue-anchor";
const CREDENTIAL_PATH = `/run/credentials/${UNIT}/${CREDENTIAL}`;
const MAX_CREDENTIAL_BYTES = 16_384;
const IMDS_PROFILE = "posta-imds-only";
const forbiddenCredentialEnvironment = Object.freeze([
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_PROFILE",
	"AWS_DEFAULT_PROFILE",
	"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
	"AWS_CONTAINER_CREDENTIALS_FULL_URI",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN",
	"AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AWS_ROLE_ARN",
	"AWS_ROLE_SESSION_NAME",
	"AWS_EC2_METADATA_DISABLED",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT",
	"AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE",
	"AWS_EC2_METADATA_V1_DISABLED",
	"AWS_ENDPOINT_URL",
	"AWS_ENDPOINT_URL_SQS",
	"AWS_SDK_LOAD_CONFIG",
	"AWS_USE_FIPS_ENDPOINT",
	"AWS_USE_DUALSTACK_ENDPOINT",
]);

const unavailable = () =>
	new Error("operational preserving SQS source unavailable");

function identity(value) {
	return [
		value.dev,
		value.ino,
		value.uid,
		value.gid,
		value.mode,
		value.nlink,
		value.size,
		value.mtimeNs,
		value.ctimeNs,
	];
}

function sameIdentity(left, right) {
	return identity(left).every(
		(value, index) => value === identity(right)[index],
	);
}

function loadAnchorCredential() {
	let descriptor;
	const bytes = Buffer.alloc(MAX_CREDENTIAL_BYTES);
	try {
		descriptor = openSync(
			CREDENTIAL_PATH,
			constants.O_RDONLY |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC |
				constants.O_NONBLOCK,
		);
		const before = fstatSync(descriptor, { bigint: true });
		const effectiveUid =
			typeof process.getuid === "function" ? process.getuid() : -1;
		if (
			!before.isFile() ||
			before.nlink !== 1n ||
			(before.mode & 0o777n) !== 0o400n ||
			![0n, BigInt(effectiveUid)].includes(before.uid) ||
			before.size < 1n ||
			before.size > BigInt(MAX_CREDENTIAL_BYTES)
		) {
			throw unavailable();
		}
		const expectedSize = Number(before.size);
		let offset = 0;
		while (offset < expectedSize) {
			const count = readSync(
				descriptor,
				bytes,
				offset,
				expectedSize - offset,
				offset,
			);
			if (count < 1) throw unavailable();
			offset += count;
		}
		const after = fstatSync(descriptor, { bigint: true });
		const current = lstatSync(CREDENTIAL_PATH, { bigint: true });
		if (!sameIdentity(before, after) || !sameIdentity(after, current)) {
			throw unavailable();
		}
		return parseOperationalPreservingSqsAnchor(bytes.subarray(0, offset));
	} catch {
		throw unavailable();
	} finally {
		bytes.fill(0);
		if (descriptor !== undefined) closeSync(descriptor);
	}
}

function operationalRuntime() {
	return (
		process.env.NODE_ENV === "production" &&
		!process.env.AWS_LAMBDA_FUNCTION_NAME &&
		process.env.AWS_CONFIG_FILE === "/dev/null" &&
		process.env.AWS_SHARED_CREDENTIALS_FILE === "/dev/null" &&
		forbiddenCredentialEnvironment.every(
			(name) => process.env[name] === undefined,
		)
	);
}

// Zero-argument production facade. Queue configuration, endpoint and credential
// source cannot be supplied by HTTP, environment options or the caller. The
// explicit IMDS-only provider avoids the default environment/shared-file/ECS/
// web-identity chain; its returned IAM principal remains unverified here.
export function createOperationalPreservingSqsSource() {
	if (!operationalRuntime()) throw unavailable();
	const anchor = loadAnchorCredential();
	const client = new SQSClient({
		region: anchor.region,
		endpoint: `https://sqs.${anchor.region}.amazonaws.com`,
		useQueueUrlAsEndpoint: false,
		ignoreConfiguredEndpointUrls: true,
		maxAttempts: 1,
		retryStrategy: singleAttemptRetryStrategy,
		credentials: fromInstanceMetadata({
			timeout: 1_000,
			maxRetries: 0,
			ec2MetadataV1Disabled: true,
			profile: IMDS_PROFILE,
		}),
	});
	try {
		return createOperationalPreservingSqsSourceEngine({
			anchor,
			client,
			drainTimeoutMs: 30_000,
			destroy: () => client.destroy(),
			runtimeGuard: operationalRuntime,
			timeoutMs: 30_000,
		});
	} catch (error) {
		client.destroy();
		throw error;
	}
}
