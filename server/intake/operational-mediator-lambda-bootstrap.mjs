// Cold-start bootstrap for the closed operational v2 mediator candidate.
// Immutable plans, bindings, witness identities and public keys are packaged
// with the Lambda version. Only observation service tokens are runtime secrets.
// The legacy handler remains CLOSED and does not import the operational V2
// runtime. Operational V2 has a separate entrypoint module.
import {
	constants,
	createHash,
	createPublicKey,
	timingSafeEqual,
	verify,
	X509Certificate,
} from "node:crypto";
import { readFileSync } from "node:fs";
import {
	captureClosedMediatorPreflightRequest,
	closedMediatorPreflightPath,
	closedMediatorPreflightSigningBytes,
} from "./closed-mediator-preflight.mjs";
import { createOperationalV2SignedWitness } from "./operational-v2-signed-witness.mjs";
import { resolveOperationalV2UnifiedWitnessBindings } from "./operational-v2-unified-witness-bindings.mjs";
import { createOperationalV2WitnessObserverClient } from "./operational-v2-witness-observer-client.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unavailable = () =>
	Object.freeze({
		statusCode: 503,
		headers: Object.freeze({
			"content-type": "application/json",
			"cache-control": "no-store",
		}),
		body: '{"error":"unavailable"}',
	});
const artifactFields = [
	"mainPlanBytes",
	"dlqPlanBytes",
	"mainBundleBytes",
	"dlqBundleBytes",
	"administrativePublicKeyPem",
	"mainWitnessPublicKeyPem",
	"dlqWitnessPublicKeyPem",
	"mainWitnessPinsBytes",
	"dlqWitnessPinsBytes",
];
const environmentFields = [
	"mainWitnessEndpoint",
	"mainServiceTokenClientId",
	"mainServiceTokenClientSecret",
	"dlqWitnessEndpoint",
	"dlqServiceTokenClientId",
	"dlqServiceTokenClientSecret",
];
const pinFields = [
	"authorityDomainId",
	"objectId",
	"witnessId",
	"observerKeyId",
];
const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const hashPattern = /^[0-9a-f]{64}$/;
const dynamoObservationFields = [
	"status",
	"uncertain",
	"tableDescriptionMatchedBeforeAndAfter",
	"physicalTableBound",
	"administrativeRootsObserved",
	"mainHeadObserved",
	"dlqQueueStateObserved",
	"dlqReservationObserved",
	"recoveryReady",
	"production",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"send",
];

function exact(value, fields) {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.keys(value).sort().join(",") !== [...fields].sort().join(",")
	)
		throw new Error("operational mediator bootstrap unavailable");
	return value;
}

function publicKey(pem) {
	if (
		typeof pem !== "string" ||
		Buffer.byteLength(pem) < 1 ||
		Buffer.byteLength(pem) > 4096
	)
		throw new Error("operational mediator bootstrap unavailable");
	const key = createPublicKey(pem);
	if (key.type !== "public" || key.asymmetricKeyType !== "ed25519")
		throw new Error("operational mediator bootstrap unavailable");
	return key;
}

function captureDynamoObservation(value) {
	const observation = exact(value, dynamoObservationFields);
	const observed = observation.status === "DYNAMO_OBSERVED_CLOSED";
	if (
		(!observed && observation.status !== "UNCERTAIN") ||
		observation.uncertain !== !observed ||
		observation.tableDescriptionMatchedBeforeAndAfter !== observed ||
		observation.administrativeRootsObserved !== observed ||
		observation.physicalTableBound !== false ||
		observation.mainHeadObserved !== false ||
		observation.dlqQueueStateObserved !== false ||
		observation.dlqReservationObserved !== false ||
		observation.recoveryReady !== false ||
		["production", "clean", "admission", "ack", "deletePermitted", "send"].some(
			(field) => observation[field] !== false,
		)
	)
		throw new Error("operational mediator bootstrap unavailable");
	return Object.freeze({ ...observation });
}

function samePublicKey(left, right) {
	const a = left.export({ type: "spki", format: "der" });
	const b = right.export({ type: "spki", format: "der" });
	return a.length === b.length && timingSafeEqual(a, b);
}

function jsonArtifact(bytes, maxDepth = 24) {
	if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > 16_384)
		throw new Error("operational mediator bootstrap unavailable");
	return parseStrictJson(Buffer.from(bytes), { maxBytes: 16_384, maxDepth });
}

function pins(bytes) {
	const value = exact(jsonArtifact(bytes, 4), pinFields);
	if (
		!idPattern.test(value.authorityDomainId ?? "") ||
		!idPattern.test(value.objectId ?? "") ||
		!idPattern.test(value.witnessId ?? "") ||
		!hashPattern.test(value.observerKeyId ?? "")
	)
		throw new Error("operational mediator bootstrap unavailable");
	return Object.freeze({ ...value });
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

function closedBootstrap(bindings, phase, dynamoObservation) {
	let closed = false;
	let preflightObserved = false;
	let preflightUncertain = false;
	const status = () =>
		Object.freeze({
			closed,
			capability: "CLOSED",
			phase,
			identity: bindings.identity,
			dynamoObservation,
			preflightObserved,
			preflightUncertain,
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		});
	return Object.freeze({
		handler: async (event) => {
			try {
				const context = event?.requestContext;
				if (
					closed ||
					event?.version !== "2.0" ||
					event.rawPath !== closedMediatorPreflightPath ||
					context?.apiId !== bindings.identity.apiId ||
					context?.http?.method !== "POST" ||
					event.isBase64Encoded !== false ||
					typeof event.body !== "string" ||
					Buffer.byteLength(event.body) > 4096
				)
					throw new Error("unavailable");
				const certificatePem =
					context?.authentication?.clientCert?.clientCertPem;
				if (
					typeof certificatePem !== "string" ||
					Buffer.byteLength(certificatePem) > 16_384
				)
					throw new Error("unavailable");
				const certificate = new X509Certificate(certificatePem);
				const now = Date.now();
				const validFrom = Date.parse(certificate.validFrom);
				const validTo = Date.parse(certificate.validTo);
				if (
					!Number.isFinite(now) ||
					!Number.isFinite(validFrom) ||
					!Number.isFinite(validTo) ||
					now < validFrom ||
					now >= validTo ||
					certificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
						bindings.identity.certificateSha256 ||
					certificate.publicKey.asymmetricKeyType !== "rsa"
				)
					throw new Error("unavailable");
				const encoded = event.headers?.["x-posta-signature"];
				if (
					typeof encoded !== "string" ||
					!/^[A-Za-z0-9_-]{342,683}$/.test(encoded)
				)
					throw new Error("unavailable");
				const signature = Buffer.from(encoded, "base64url");
				if (signature.toString("base64url") !== encoded)
					throw new Error("unavailable");
				const request = captureClosedMediatorPreflightRequest(
					parseStrictJson(Buffer.from(event.body), {
						maxBytes: 4096,
						maxDepth: 4,
					}),
				);
				if (
					request.installationId !== bindings.identity.installationId ||
					request.generationId !== bindings.identity.generationId ||
					request.epochId !== bindings.identity.epochId ||
					request.sessionId !== bindings.dlq.binding.sessionId ||
					request.apiId !== bindings.identity.apiId ||
					request.certificateSha256 !== bindings.identity.certificateSha256 ||
					request.rootVersion !== bindings.identity.rootVersion ||
					request.bindingDigest !== bindings.dlq.expectedBindingDigest ||
					!verify(
						"sha256",
						closedMediatorPreflightSigningBytes(request),
						{
							key: certificate.publicKey,
							padding: constants.RSA_PKCS1_PSS_PADDING,
							saltLength: 32,
						},
						signature,
					)
				)
					throw new Error("unavailable");
				preflightObserved = true;
				preflightUncertain = false;
			} catch {
				preflightUncertain = true;
			}
			return unavailable();
		},
		closeAndWait: async () => {
			closed = true;
			return status();
		},
		status,
	});
}

async function createBootstrap(
	options,
	observer,
	observedPhase,
) {
	if (
		process.env.NODE_ENV !== "production" ||
		!process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw new Error("operational mediator bootstrap unavailable");
	const input = exact(options, ["artifacts", "environment"]);
	const artifacts = exact(input.artifacts, artifactFields);
	const environment = exact(
		input.environment,
		observer ? [...environmentFields, "authorityTableArn"] : environmentFields,
	);
	if (
		environment.mainWitnessEndpoint === environment.dlqWitnessEndpoint ||
		environment.mainServiceTokenClientId ===
			environment.dlqServiceTokenClientId ||
		environment.mainServiceTokenClientSecret ===
			environment.dlqServiceTokenClientSecret
	)
		throw new Error("operational mediator bootstrap unavailable");
	try {
		const mainPlan = jsonArtifact(artifacts.mainPlanBytes);
		const dlqPlan = jsonArtifact(artifacts.dlqPlanBytes);
		const mainPins = pins(artifacts.mainWitnessPinsBytes);
		const dlqPins = pins(artifacts.dlqWitnessPinsBytes);
		if (
			mainPins.objectId === dlqPins.objectId ||
			mainPins.witnessId === dlqPins.witnessId ||
			mainPins.observerKeyId === dlqPins.observerKeyId
		)
			throw new Error("operational mediator bootstrap unavailable");
		const administrativeKey = publicKey(artifacts.administrativePublicKeyPem);
		const mainWitnessKey = publicKey(artifacts.mainWitnessPublicKeyPem);
		const dlqWitnessKey = publicKey(artifacts.dlqWitnessPublicKeyPem);
		if (
			samePublicKey(administrativeKey, mainWitnessKey) ||
			samePublicKey(administrativeKey, dlqWitnessKey) ||
			samePublicKey(mainWitnessKey, dlqWitnessKey)
		)
			throw new Error("operational mediator bootstrap unavailable");
		const resolveBindings = async () => {
			const mainClient = createOperationalV2WitnessObserverClient({
				endpoint: environment.mainWitnessEndpoint,
				serviceTokenClientId: environment.mainServiceTokenClientId,
				serviceTokenClientSecret: environment.mainServiceTokenClientSecret,
				timeoutMs: 5000,
				maxResponseBytes: 16_384,
			});
			const dlqClient = createOperationalV2WitnessObserverClient({
				endpoint: environment.dlqWitnessEndpoint,
				serviceTokenClientId: environment.dlqServiceTokenClientId,
				serviceTokenClientSecret: environment.dlqServiceTokenClientSecret,
				timeoutMs: 5000,
				maxResponseBytes: 16_384,
			});
			const mainWitness = createOperationalV2SignedWitness({
				plan: mainPlan,
				publicKey: mainWitnessKey,
				pinsBytes: Buffer.from(artifacts.mainWitnessPinsBytes),
				...mainPins,
				observerClient: mainClient,
				timeoutMs: 6000,
			});
			const dlqWitness = createOperationalV2SignedWitness({
				plan: dlqPlan,
				publicKey: dlqWitnessKey,
				pinsBytes: Buffer.from(artifacts.dlqWitnessPinsBytes),
				...dlqPins,
				observerClient: dlqClient,
				timeoutMs: 6000,
			});
			let result;
			let failure;
			try {
				result = await resolveOperationalV2UnifiedWitnessBindings({
					mainPlan,
					dlqPlan,
					mainWitness,
					dlqWitness,
					mainBundleBytes: Buffer.from(artifacts.mainBundleBytes),
					dlqBundleBytes: Buffer.from(artifacts.dlqBundleBytes),
					administrativePublicKeyPem: artifacts.administrativePublicKeyPem,
				});
			} catch (error) {
				failure = error;
			} finally {
				const settled = await Promise.allSettled([
					mainWitness.closeAndWait(),
					dlqWitness.closeAndWait(),
					mainClient.closeAndWait(),
					dlqClient.closeAndWait(),
				]);
				if (settled.some((item) => item.status === "rejected"))
					failure ??= new Error("operational mediator bootstrap unavailable");
			}
			if (failure || !result) throw failure;
			return result;
		};
		const observeFreshly = async () => {
			const bindings = await resolveBindings();
			const expectedTableArn = `arn:aws:dynamodb:${bindings.identity.table.region}:${bindings.identity.table.account}:table/${bindings.identity.table.tableName}`;
			if (observer && environment.authorityTableArn !== expectedTableArn)
				throw new Error("operational mediator bootstrap unavailable");
			const dynamoObservation = observer
				? captureDynamoObservation(
						await observer({
							bindings,
							mainBundleBytes: Buffer.from(artifacts.mainBundleBytes),
							dlqBundleBytes: Buffer.from(artifacts.dlqBundleBytes),
							administrativePublicKeyPem: artifacts.administrativePublicKeyPem,
							timeoutMs: 5000,
						}),
					)
				: Object.freeze({
						status: "NOT_OBSERVED",
						uncertain: true,
						tableDescriptionMatchedBeforeAndAfter: false,
						physicalTableBound: false,
						administrativeRootsObserved: false,
						mainHeadObserved: false,
						dlqQueueStateObserved: false,
						dlqReservationObserved: false,
						recoveryReady: false,
						production: false,
						clean: false,
						admission: false,
						ack: false,
						deletePermitted: false,
						send: false,
					});
			return Object.freeze({
				bindings,
				dynamoObservation,
				evidence: Object.freeze({
					mainWitnessDigest: sha256(artifacts.mainWitnessPinsBytes),
					dlqWitnessDigest: sha256(artifacts.dlqWitnessPinsBytes),
					mainRootDigest: bindings.main.expectedAnchorDigest,
					dlqRootDigest: bindings.dlq.expectedAnchorDigest,
					mainBindingDigest: bindings.main.expectedBindingDigest,
					dlqBindingDigest: bindings.dlq.expectedBindingDigest,
					tableDigest: sha256(
						Buffer.from(JSON.stringify(bindings.identity.table)),
					),
				}),
			});
		};
		const initial = await observeFreshly();
		const closed = closedBootstrap(
			initial.bindings,
			observer ? observedPhase : "Operational",
			initial.dynamoObservation,
		);
		let disposed = false;
		return Object.freeze({
			handler: closed.handler,
			status: closed.status,
			async observeFreshly() {
				if (disposed || !observer)
					throw new Error("operational mediator bootstrap unavailable");
				return observeFreshly();
			},
			async closeAndWait() {
				disposed = true;
				const result = await closed.closeAndWait();
				return result;
			},
		});
	} catch (error) {
		throw new Error("operational mediator bootstrap unavailable", {
			cause: error,
		});
	}
}

export async function createOperationalMediatorLambdaBootstrap(options) {
	return createBootstrap(options);
}

export async function createObservedClosedMediatorLambdaBootstrap(
	options,
	observer,
) {
	if (typeof observer !== "function")
		throw new Error("operational mediator bootstrap unavailable");
	return createBootstrap(options, observer, "ObservedClosed");
}

export function packagedArtifacts() {
	const read = (name, limit) => {
		const bytes = readFileSync(
			new URL(`./operational-mediator/${name}`, import.meta.url),
		);
		if (!Buffer.isBuffer(bytes) || bytes.length < 1 || bytes.length > limit)
			throw new Error("operational mediator bootstrap unavailable");
		return bytes;
	};
	return Object.freeze({
		mainPlanBytes: read("main-plan.json", 16_384),
		dlqPlanBytes: read("dlq-plan.json", 16_384),
		mainBundleBytes: read("main-bundle.json", 16_384),
		dlqBundleBytes: read("dlq-bundle.json", 16_384),
		administrativePublicKeyPem: read(
			"administrative-public-key.pem",
			4096,
		).toString("utf8"),
		mainWitnessPublicKeyPem: read("main-witness-public-key.pem", 4096).toString(
			"utf8",
		),
		dlqWitnessPublicKeyPem: read("dlq-witness-public-key.pem", 4096).toString(
			"utf8",
		),
		mainWitnessPinsBytes: read("main-witness-pins.json", 4096),
		dlqWitnessPinsBytes: read("dlq-witness-pins.json", 4096),
	});
}

export function packagedEnvironment() {
	return Object.freeze({
		mainWitnessEndpoint: process.env.POSTA_MAIN_WITNESS_ENDPOINT,
		mainServiceTokenClientId: process.env.POSTA_MAIN_WITNESS_CLIENT_ID,
		mainServiceTokenClientSecret: process.env.POSTA_MAIN_WITNESS_CLIENT_SECRET,
		dlqWitnessEndpoint: process.env.POSTA_DLQ_WITNESS_ENDPOINT,
		dlqServiceTokenClientId: process.env.POSTA_DLQ_WITNESS_CLIENT_ID,
		dlqServiceTokenClientSecret: process.env.POSTA_DLQ_WITNESS_CLIENT_SECRET,
	});
}

export function createObservedClosedPackagedHandler(observer) {
	if (typeof observer !== "function")
		throw new Error("operational mediator bootstrap unavailable");
	let observedInitialization;
	let observedInitializationFailed = false;
	return async (event) => {
		if (
			observedInitializationFailed ||
			process.env.NODE_ENV !== "production" ||
			!process.env.AWS_LAMBDA_FUNCTION_NAME
		)
			return unavailable();
		try {
			if (process.env.POSTA_MEDIATOR_PHASE !== "ObservedClosed")
				throw new Error("operational mediator bootstrap unavailable");
			observedInitialization ??= createObservedClosedMediatorLambdaBootstrap(
				{
					artifacts: packagedArtifacts(),
					environment: Object.freeze({
						...packagedEnvironment(),
						authorityTableArn: process.env.POSTA_AUTHORITY_TABLE_ARN,
					}),
				},
				observer,
			);
			const runtime = await observedInitialization;
			return await runtime.handler(event);
		} catch {
			observedInitializationFailed = true;
			return unavailable();
		}
	};
}

let initialization;
let initializationFailed = false;

export async function handler(event) {
	if (
		initializationFailed ||
		process.env.NODE_ENV !== "production" ||
		!process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		return unavailable();
	try {
		initialization ??= createOperationalMediatorLambdaBootstrap({
			artifacts: packagedArtifacts(),
			environment: packagedEnvironment(),
		});
		const runtime = await initialization;
		return await runtime.handler(event);
	} catch {
		initializationFailed = true;
		return unavailable();
	}
}
