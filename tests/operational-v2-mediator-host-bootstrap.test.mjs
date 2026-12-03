import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	constants,
	createHash,
	createPrivateKey,
	generateKeyPairSync,
	sign,
	X509Certificate,
} from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { prepareDlqEndpoint } from "../scripts/prepare-dlq-endpoint.mjs";
import { prepareDlqBinding } from "../scripts/prepare-mediator-binding.mjs";
import { administrativeWitnessObservationBytes } from "../server/intake/administrative-witness-admin-command.mjs";
import {
	closedMediatorPreflightPath,
	closedMediatorPreflightSigningBytes,
} from "../server/intake/closed-mediator-preflight.mjs";
import { dlqMediatorBindingBytes } from "../server/intake/dlq-mediator-composition.mjs";
import { serializeAdministrativeWitnessState } from "../server/intake/experimental-administrative-witness-sqlite.mjs";
import { assertOperationalUnifiedWitnessBindings } from "../server/intake/experimental-unified-witness-bindings.mjs";
import { mediatorBindingBytes } from "../server/intake/mediator-composition-candidate.mjs";
import {
	captureOperationalAttestedClosedResponse,
	operationalAttestedClosedPath,
	operationalAttestedClosedSigningBytes,
} from "../server/intake/operational-attested-closed-contract.mjs";
import { createAttestedClosedMediatorLambdaBootstrap } from "../server/intake/operational-attested-closed-lambda-bootstrap.mjs";
import {
	createObservedClosedMediatorLambdaBootstrap,
	createOperationalMediatorLambdaBootstrap,
} from "../server/intake/operational-mediator-lambda-bootstrap.mjs";
import { observeOperationalV2DynamoClosed } from "../server/intake/operational-v2-dynamo-observed-closed.mjs";
import {
	assertOperationalV2SignedWitness,
	createOperationalV2SignedWitness,
	operationalV2SignedWitnessProvenance,
} from "../server/intake/operational-v2-signed-witness.mjs";
import { verifyOperationalV2WitnessObservation } from "../server/intake/operational-v2-witness-observation.mjs";
import { resolveOperationalV2UnifiedWitnessBindings } from "../server/intake/operational-v2-unified-witness-bindings.mjs";
import { createOperationalV2WitnessObserverClient } from "../server/intake/operational-v2-witness-observer-client.mjs";
import { inspectProtectedCoordinatorCredential } from "../server/intake/protected-coordinator-credential.mjs";
import { authorityAnchorSigningBytes } from "../server/intake/signed-authority-anchor.mjs";

const previousEnvironment = Object.fromEntries(
	["NODE_ENV", "AWS_LAMBDA_FUNCTION_NAME"].map((name) => [
		name,
		process.env[name],
	]),
);
const previousFetch = globalThis.fetch;
const table = Object.freeze({
	account: "620444453976",
	region: "us-east-2",
	tableName: "posta-fixture",
	tableId: "01234567-89ab-cdef-0123-456789abcdef",
});
const apiId = "abcde";
const authorityDomainId = "cloudflare-rhcursos";
const administrativeKeys = generateKeyPairSync("ed25519");
const mainWitnessKeys = generateKeyPairSync("ed25519");
const dlqWitnessKeys = generateKeyPairSync("ed25519");
const mainObserverKeys = generateKeyPairSync("ed25519");
const dlqObserverKeys = generateKeyPairSync("ed25519");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const mainObserverKeyId = digest(
	mainObserverKeys.publicKey.export({ type: "spki", format: "der" }),
);
const dlqObserverKeyId = digest(
	dlqObserverKeys.publicKey.export({ type: "spki", format: "der" }),
);
const access = Object.freeze({
	main: Object.freeze({
		id: `${"1".repeat(32)}.access`,
		secret: "2".repeat(64),
	}),
	dlq: Object.freeze({
		id: `${"3".repeat(32)}.access`,
		secret: "4".repeat(64),
	}),
});
let certificateFixture;

before(() => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-mediator-fixture";
	const directory = mkdtempSync(join(tmpdir(), "posta-v2-mediator-host-"));
	const caKey = join(directory, "ca.key");
	const caPath = join(directory, "ca.crt");
	execFileSync(
		"openssl",
		[
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			caKey,
			"-out",
			caPath,
			"-days",
			"30",
			"-subj",
			"/CN=fixture",
			"-addext",
			"basicConstraints=critical,CA:TRUE",
			"-addext",
			"keyUsage=critical,keyCertSign,cRLSign",
		],
		{ stdio: "ignore" },
	);
	chmodSync(caKey, 0o600);
	const issued = join(directory, "client");
	execFileSync(
		"python3",
		[
			"scripts/issue-mediator-client-cert.py",
			"--ca-cert",
			caPath,
			"--ca-key",
			caKey,
			"--output-dir",
			issued,
			"--generation",
			"generation-v2",
			"--days",
			"7",
		],
		{ stdio: "ignore" },
	);
	certificateFixture = Object.freeze({
		directory,
		certificatePem: readFileSync(join(issued, "client.crt"), "utf8"),
		privateKeyBytes: readFileSync(join(issued, "client.key")),
		serverCaPem: readFileSync(caPath, "utf8"),
	});
});

after(() => {
	globalThis.fetch = previousFetch;
	for (const [name, value] of Object.entries(previousEnvironment)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	if (certificateFixture)
		rmSync(certificateFixture.directory, { recursive: true, force: true });
});

function authority(storeId, rootVersion = "7") {
	const payload = {
		format: 1,
		installationId: "install-v2",
		storeId,
		rootVersion,
		table,
	};
	const bytes = authorityAnchorSigningBytes(payload);
	return Object.freeze({
		payload,
		bytes,
		digest: digest(bytes),
		envelope: Object.freeze({
			payload,
			signature: sign(null, bytes, administrativeKeys.privateKey).toString(
				"base64url",
			),
		}),
	});
}

function mainBundle({ generationId, epochId, certificateSha256 }) {
	const root = authority("main");
	const binding = {
		installationId: "install-v2",
		storeId: "main",
		generationId,
		epochId,
		apiId,
		certificateSha256,
		anchorDigest: root.digest,
		rootVersion: "7",
	};
	const bytes = mediatorBindingBytes(binding);
	return Object.freeze({
		envelope: root.envelope,
		binding,
		bindingSignature: sign(null, bytes, administrativeKeys.privateKey).toString(
			"base64url",
		),
		expectedAnchorDigest: root.digest,
		expectedBindingDigest: digest(bytes),
		expectedRootVersion: "7",
		publicKeyPem: administrativeKeys.publicKey.export({
			type: "spki",
			format: "pem",
		}),
	});
}

function identity(kind, values) {
	return Object.freeze({
		installationId: values.installationId,
		generationId: values.generationId,
		epochId: values.epochId,
		subjectId: kind === "main" ? values.storeId : values.sessionId,
		rootVersion: values.rootVersion,
		bindingDigest: values.bindingDigest,
		table,
	});
}

function plan(kind, selected) {
	const main = kind === "main";
	const previous = identity(kind, {
		installationId: "install-v2",
		generationId: `previous-${kind}`,
		epochId: `previous-${kind}`,
		storeId: "main",
		sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		rootVersion: "6",
		bindingDigest: "2".repeat(64),
	});
	const pending = identity(kind, selected);
	const barrier = identity(kind, {
		installationId: "install-v2",
		generationId: `barrier-${kind}`,
		epochId: `barrier-${kind}`,
		storeId: "main",
		sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
		rootVersion: "7",
		bindingDigest: "3".repeat(64),
	});
	const binding = (value) => ({
		installationId: value.installationId,
		generationId: value.generationId,
		epochId: value.epochId,
		rootVersion: value.rootVersion,
		digest: value.bindingDigest,
		table: value.table,
		...(main ? { storeId: value.subjectId } : { sessionId: value.subjectId }),
	});
	const summary = {
		kind,
		previous: binding(previous),
		pending: binding(pending),
		barrier: binding(barrier),
	};
	return Object.freeze({
		format: 1,
		operationId: digest(
			Buffer.from(
				JSON.stringify(["posta/two-domain-root-transition/v1", summary]),
			),
		),
		kind,
		previous,
		pending,
		barrier,
		clean: false,
		admission: false,
		ack: false,
		send: false,
	});
}

function buildFixture({
	dlqGeneration = "generation-v2",
	mainCertificateSha256,
} = {}) {
	const certificate = new X509Certificate(certificateFixture.certificatePem);
	const certificateSha256 = certificate.fingerprint256
		.replaceAll(":", "")
		.toLowerCase();
	const generationId = "generation-v2";
	const epochId = "epoch-v2";
	const main = mainBundle({
		generationId,
		epochId,
		certificateSha256: mainCertificateSha256 ?? certificateSha256,
	});
	const dlqConfig = {
		installationId: "install-v2",
		storeId: "dlq",
		generationId: dlqGeneration,
		epochId,
		sessionId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
		apiId,
		rootVersion: "7",
		table,
	};
	const dlq = prepareDlqBinding({
		config: dlqConfig,
		clientCertificate: certificate,
		issuerCertificate: new X509Certificate(certificateFixture.serverCaPem),
		privateKey: administrativeKeys.privateKey,
	});
	const mainPlan = plan("main", {
		...main.binding,
		bindingDigest: main.expectedBindingDigest,
	});
	const dlqPlan = plan("dlq", {
		...dlqConfig,
		bindingDigest: dlq.expectedBindingDigest,
	});
	const pins = Object.freeze({
		main: Object.freeze({
			authorityDomainId,
			objectId: "main-object-v2",
			witnessId: "main-witness-v2",
			observerKeyId: mainObserverKeyId,
		}),
		dlq: Object.freeze({
			authorityDomainId,
			objectId: "dlq-object-v2",
			witnessId: "dlq-witness-v2",
			observerKeyId: dlqObserverKeyId,
		}),
	});
	const artifacts = Object.freeze({
		mainPlanBytes: Buffer.from(JSON.stringify(mainPlan)),
		dlqPlanBytes: Buffer.from(JSON.stringify(dlqPlan)),
		mainBundleBytes: Buffer.from(JSON.stringify(main)),
		dlqBundleBytes: Buffer.from(JSON.stringify(dlq)),
		administrativePublicKeyPem: administrativeKeys.publicKey.export({
			type: "spki",
			format: "pem",
		}),
		mainWitnessPublicKeyPem: mainWitnessKeys.publicKey.export({
			type: "spki",
			format: "pem",
		}),
		dlqWitnessPublicKeyPem: dlqWitnessKeys.publicKey.export({
			type: "spki",
			format: "pem",
		}),
		mainWitnessPinsBytes: Buffer.from(JSON.stringify(pins.main)),
		dlqWitnessPinsBytes: Buffer.from(JSON.stringify(pins.dlq)),
	});
	const environment = Object.freeze({
		mainWitnessEndpoint: "https://main-witness.example.com/v2/witness/observe",
		mainServiceTokenClientId: access.main.id,
		mainServiceTokenClientSecret: access.main.secret,
		dlqWitnessEndpoint: "https://dlq-witness.example.com/v2/witness/observe",
		dlqServiceTokenClientId: access.dlq.id,
		dlqServiceTokenClientSecret: access.dlq.secret,
	});
	return { main, dlq, mainPlan, dlqPlan, pins, artifacts, environment };
}

function signedObservation(item, request, options = {}) {
	const stateName = options.state ?? "RESOLVED";
	const winner = stateName === "RESOLVED" ? "PENDING" : null;
	const authorizationDigest =
		item.kind === "main" ? "c".repeat(64) : "e".repeat(64);
	const state = {
		format: 1,
		witnessId: item.pins.witnessId,
		witnessVersion: options.version ?? "3",
		authorizationDigest,
		operationId: item.plan.operationId,
		kind: item.kind,
		plan: item.plan,
		state: stateName,
		winner,
	};
	const head = {
		operationId: item.plan.operationId,
		witnessVersion: state.witnessVersion,
		stateSha256: digest(
			Buffer.from(serializeAdministrativeWitnessState(state), "utf8"),
		),
		ledgerDigest:
			options.ledgerDigest ?? (item.kind === "main" ? "d" : "f").repeat(64),
		authorizationDigest,
	};
	const observation = {
		format: 2,
		...item.pins,
		challenge: options.challenge ?? request.challenge,
		request: "observe",
		operationId: item.plan.operationId,
		state,
		head,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	};
	const signature = sign(
		null,
		administrativeWitnessObservationBytes(observation),
		item.keys.privateKey,
	).toString("base64url");
	if (options.tamperLedger) observation.head.ledgerDigest = "0".repeat(64);
	if (options.tamperAuthorization)
		observation.head.authorizationDigest = "0".repeat(64);
	if (options.tamperState)
		observation.state.authorizationDigest = "0".repeat(64);
	return {
		observation,
		signature,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	};
}

function installFetch(fixture, options = {}) {
	let lost = options.loseFirst === true;
	const cached = new Map();
	globalThis.fetch = async (url, init) => {
		if (lost) {
			lost = false;
			throw new Error("synthetic response lost");
		}
		const hostname = new URL(url).hostname;
		const kind = hostname.startsWith("main-") ? "main" : "dlq";
		const expectedAccess = access[kind];
		if (
			init.headers["cf-access-client-id"] !== expectedAccess.id ||
			init.headers["cf-access-client-secret"] !== expectedAccess.secret
		)
			return new Response("{}", {
				status: 403,
				headers: { "content-type": "application/json" },
			});
		const request = JSON.parse(init.body);
		const item = {
			kind,
			plan: kind === "main" ? fixture.mainPlan : fixture.dlqPlan,
			pins: fixture.pins[kind],
			keys: kind === "main" ? mainWitnessKeys : dlqWitnessKeys,
		};
		const body =
			options.replayChallenge && cached.has(kind)
				? cached.get(kind)
				: JSON.stringify(
						signedObservation(item, request, {
							state: options.preparedKind === kind ? "PREPARED" : "RESOLVED",
							tamperLedger: options.tamperLedgerKind === kind,
							tamperAuthorization: options.tamperAuthorizationKind === kind,
							tamperState: options.tamperStateKind === kind,
						}),
					);
		cached.set(kind, body);
		return new Response(body, {
			status: 200,
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
			},
		});
	};
}

async function resolveFixtureBindings(fixture) {
	installFetch(fixture);
	const witness = (kind) => {
		const client = createOperationalV2WitnessObserverClient({
			endpoint: fixture.environment[`${kind}WitnessEndpoint`],
			serviceTokenClientId: fixture.environment[`${kind}ServiceTokenClientId`],
			serviceTokenClientSecret:
				fixture.environment[`${kind}ServiceTokenClientSecret`],
			timeoutMs: 1000,
			maxResponseBytes: 16_384,
		});
		return createOperationalV2SignedWitness({
			plan: fixture[`${kind}Plan`],
			publicKey:
				kind === "main" ? mainWitnessKeys.publicKey : dlqWitnessKeys.publicKey,
			pinsBytes: Buffer.from(fixture.artifacts[`${kind}WitnessPinsBytes`]),
			...fixture.pins[kind],
			observerClient: client,
			timeoutMs: 1500,
		});
	};
	return resolveOperationalV2UnifiedWitnessBindings({
		mainPlan: fixture.mainPlan,
		dlqPlan: fixture.dlqPlan,
		mainWitness: witness("main"),
		dlqWitness: witness("dlq"),
		mainBundleBytes: fixture.artifacts.mainBundleBytes,
		dlqBundleBytes: fixture.artifacts.dlqBundleBytes,
		administrativePublicKeyPem: fixture.artifacts.administrativePublicKeyPem,
	});
}

function tableDescription(overrides = {}) {
	return {
		$metadata: { httpStatusCode: 200 },
		Table: {
			TableName: table.tableName,
			TableId: table.tableId,
			TableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,
			TableStatus: "ACTIVE",
			DeletionProtectionEnabled: true,
			KeySchema: [
				{ AttributeName: "pk", KeyType: "HASH" },
				{ AttributeName: "sk", KeyType: "RANGE" },
			],
			AttributeDefinitions: [
				{ AttributeName: "pk", AttributeType: "S" },
				{ AttributeName: "sk", AttributeType: "S" },
			],
			...overrides,
		},
	};
}

function dynamoClient(fixture, mutation = {}) {
	const calls = [];
	return {
		calls,
		async send(command) {
			calls.push(command);
			if (command.constructor.name === "DescribeTableCommand") {
				return tableDescription(
					calls.filter(
						(item) => item.constructor.name === "DescribeTableCommand",
					).length === 2
						? mutation.afterTable
						: mutation.beforeTable,
				);
			}
			assert.equal(command.constructor.name, "TransactGetItemsCommand");
			assert.equal(command.input.TransactItems.length, 8);
			assert.deepEqual(
				command.input.TransactItems.map((item) => item.Get.Key.sk.S),
				[
					"MEDIATOR_BINDING",
					`GEN#${fixture.main.binding.generationId}`,
					`EPOCH#${fixture.main.binding.epochId}`,
					`VERSION#${fixture.main.binding.rootVersion}`,
					"BINDING",
					`GEN#${fixture.dlq.binding.generationId}`,
					`SESSION#${fixture.dlq.binding.sessionId}`,
					`VERSION#${fixture.dlq.binding.rootVersion}`,
				],
			);
			const responses = command.input.TransactItems.map(({ Get }, index) => {
				const main = index < 4;
				const source = main ? fixture.main : fixture.dlq;
				const identity = main
					? {
							protocol: { N: "1" },
							installation_id: { S: source.binding.installationId },
							store_id: { S: source.binding.storeId },
							generation_id: { S: source.binding.generationId },
							epoch_id: { S: source.binding.epochId },
							root_version: { N: source.binding.rootVersion },
							binding_digest: { S: source.expectedBindingDigest },
						}
					: {
							protocol: { N: "1" },
							installation_id: { S: source.binding.installationId },
							generation_id: { S: source.binding.generationId },
							session_id: { S: source.binding.sessionId },
							root_version: { N: source.binding.rootVersion },
							binding_digest: { S: source.expectedBindingDigest },
						};
				const root = index === 0 || index === 4;
				return {
					Item: {
						...Get.Key,
						...identity,
						...(root
							? {
									phase: {
										S: mutation.phaseAt === index ? mutation.phase : "CLOSED",
									},
								}
							: {}),
					},
				};
			});
			if (Number.isInteger(mutation.missingAt))
				responses[mutation.missingAt] = {};
			if (mutation.swapLedgers)
				[responses[1], responses[2]] = [responses[2], responses[1]];
			if (mutation.extraResponse) responses.push({});
			return { $metadata: { httpStatusCode: 200 }, Responses: responses };
		},
	};
}

function observeRequest(plan, byte) {
	return {
		format: 1,
		request: "observe",
		challenge: Buffer.alloc(32, byte).toString("base64url"),
		operationId: plan.operationId,
		kind: plan.kind,
		winner: null,
		minimumWitnessVersion: "0",
		expectedRootVersion: plan.pending.rootVersion,
		expectedBindingDigest: plan.pending.bindingDigest,
	};
}

function hostIdentity(fixture) {
	const trustedPins = {
		publicKeyPem: fixture.dlq.publicKeyPem,
		rootVersion: fixture.dlq.expectedRootVersion,
		anchorDigest: fixture.dlq.expectedAnchorDigest,
		bindingDigest: fixture.dlq.expectedBindingDigest,
		installationId: fixture.dlq.binding.installationId,
		generationId: fixture.dlq.binding.generationId,
		epochId: fixture.dlq.binding.epochId,
		sessionId: fixture.dlq.binding.sessionId,
	};
	const origin = "https://mediator.invalid";
	const endpoint = prepareDlqEndpoint({
		bundleBytes: fixture.artifacts.dlqBundleBytes,
		trustedPins,
		origin,
		serverCaPem: certificateFixture.serverCaPem,
		privateKey: administrativeKeys.privateKey,
	});
	return inspectProtectedCoordinatorCredential({
		publicFiles: {
			bundleBytes: fixture.artifacts.dlqBundleBytes,
			...endpoint,
			serverCaPem: certificateFixture.serverCaPem,
			certificatePem: certificateFixture.certificatePem,
		},
		trust: {
			trustedPins,
			expectedOrigin: origin,
			expectedServerCaSha256: digest(certificateFixture.serverCaPem),
		},
		privateKeyBytes: certificateFixture.privateKeyBytes,
	});
}

function preflightEvent(host, overrides = {}) {
	const now = Date.now();
	const request = {
		format: 1,
		request: "closed-preflight",
		challenge: Buffer.alloc(32, overrides.challengeByte ?? 31).toString(
			"base64url",
		),
		issuedAt: new Date(now - (overrides.ageMs ?? 0)).toISOString(),
		expiresAt: new Date(now + (overrides.expiresInMs ?? 10_000)).toISOString(),
		installationId: host.installationId,
		generationId: overrides.generationId ?? host.generationId,
		epochId: host.epochId,
		sessionId: host.sessionId,
		apiId: host.apiId,
		certificateSha256: host.certificateSha256,
		rootVersion: host.rootVersion,
		bindingDigest: host.bindingDigest,
	};
	const body = JSON.stringify(request);
	const signingNow = overrides.ageMs ? Date.parse(request.issuedAt) : now;
	const signature = sign(
		"sha256",
		closedMediatorPreflightSigningBytes(request, signingNow),
		{
			key: createPrivateKey(certificateFixture.privateKeyBytes),
			padding: constants.RSA_PKCS1_PSS_PADDING,
			saltLength: 32,
		},
	).toString("base64url");
	return {
		version: "2.0",
		rawPath: closedMediatorPreflightPath,
		isBase64Encoded: false,
		body,
		headers: { "x-posta-signature": signature },
		requestContext: {
			apiId: host.apiId,
			http: { method: "POST" },
			authentication: {
				clientCert: { clientCertPem: certificateFixture.certificatePem },
			},
		},
	};
}

function attestedEvent(host, challengeByte = 41) {
	const now = Date.now();
	const request = {
		format: 1,
		request: "attest-closed",
		sequence: 1,
		challenge: Buffer.alloc(32, challengeByte).toString("base64url"),
		issuedAt: new Date(now).toISOString(),
		expiresAt: new Date(now + 10_000).toISOString(),
		installationId: host.installationId,
		generationId: host.generationId,
		epochId: host.epochId,
		sessionId: host.sessionId,
		apiId: host.apiId,
		certificateSha256: host.certificateSha256,
		rootVersion: host.rootVersion,
		bindingDigest: host.bindingDigest,
	};
	const body = JSON.stringify(request);
	const signature = sign(
		"sha256",
		operationalAttestedClosedSigningBytes(request, now),
		{
			key: createPrivateKey(certificateFixture.privateKeyBytes),
			padding: constants.RSA_PKCS1_PSS_PADDING,
			saltLength: 32,
		},
	).toString("base64url");
	return {
		request,
		event: {
			version: "2.0",
			rawPath: operationalAttestedClosedPath,
			isBase64Encoded: false,
			body,
			headers: { "x-posta-signature": signature },
			requestContext: {
				apiId: host.apiId,
				http: { method: "POST" },
				authentication: {
					clientCert: { clientCertPem: certificateFixture.certificatePem },
				},
			},
		},
	};
}

test("signed v2 observations produce only a CLOSED Lambda binding equal to host identity", async () => {
	const fixture = buildFixture();
	installFetch(fixture);
	const bootstrap = await createOperationalMediatorLambdaBootstrap({
		artifacts: fixture.artifacts,
		environment: fixture.environment,
	});
	const host = hostIdentity(fixture);
	const event = preflightEvent(host);
	assert.equal((await bootstrap.handler(event)).statusCode, 503);
	assert.deepEqual(bootstrap.status(), {
		closed: false,
		capability: "CLOSED",
		phase: "Operational",
		identity: {
			installationId: host.installationId,
			generationId: host.generationId,
			epochId: host.epochId,
			rootVersion: host.rootVersion,
			apiId: host.apiId,
			certificateSha256: host.certificateSha256,
			table,
		},
		dynamoObservation: {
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
		},
		preflightObserved: true,
		preflightUncertain: false,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
	assert.equal((await bootstrap.handler(event)).statusCode, 503);
	assert.equal(bootstrap.status().preflightObserved, true);
	assert.equal(bootstrap.status().preflightUncertain, false);
	assert.equal((await bootstrap.closeAndWait()).closed, true);
});

test("closed Lambda rejects expired, generation-swapped and certificate-swapped preflights", async () => {
	for (const mutation of [
		{ generationId: "other-generation", challengeByte: 21 },
		{ ageMs: 12_000, expiresInMs: -1, challengeByte: 22 },
	]) {
		const fixture = buildFixture();
		installFetch(fixture);
		const bootstrap = await createOperationalMediatorLambdaBootstrap({
			artifacts: fixture.artifacts,
			environment: fixture.environment,
		});
		const host = hostIdentity(fixture);
		assert.equal(
			(await bootstrap.handler(preflightEvent(host, mutation))).statusCode,
			503,
		);
		assert.equal(bootstrap.status().preflightObserved, false);
		assert.equal(bootstrap.status().preflightUncertain, true);
	}
	const fixture = buildFixture();
	installFetch(fixture);
	const bootstrap = await createOperationalMediatorLambdaBootstrap({
		artifacts: fixture.artifacts,
		environment: fixture.environment,
	});
	const host = hostIdentity(fixture);
	const event = preflightEvent(host, { challengeByte: 23 });
	event.requestContext.authentication.clientCert.clientCertPem =
		certificateFixture.serverCaPem;
	assert.equal((await bootstrap.handler(event)).statusCode, 503);
	assert.equal(bootstrap.status().preflightObserved, false);
});

test("observer transport exposes only bounded POST observation in production Lambda", async () => {
	const fixture = buildFixture();
	assert.throws(
		() =>
			createOperationalV2WitnessObserverClient({
				endpoint: "https://main-witness.example.com/v2/witness/admin",
				serviceTokenClientId: access.main.id,
				serviceTokenClientSecret: access.main.secret,
				timeoutMs: 1000,
				maxResponseBytes: 16_384,
			}),
		/unavailable/,
	);
	const previous = process.env.NODE_ENV;
	process.env.NODE_ENV = "test";
	try {
		assert.throws(
			() =>
				createOperationalV2WitnessObserverClient({
					endpoint: fixture.environment.mainWitnessEndpoint,
					serviceTokenClientId: access.main.id,
					serviceTokenClientSecret: access.main.secret,
					timeoutMs: 1000,
					maxResponseBytes: 16_384,
				}),
			/unavailable/,
		);
	} finally {
		process.env.NODE_ENV = previous;
	}
	const client = createOperationalV2WitnessObserverClient({
		endpoint: fixture.environment.mainWitnessEndpoint,
		serviceTokenClientId: access.main.id,
		serviceTokenClientSecret: access.main.secret,
		timeoutMs: 1000,
		maxResponseBytes: 256,
	});
	assert.equal(Object.hasOwn(client, "admin"), false);
	globalThis.fetch = async () =>
		new Response("{}", {
			status: 200,
			headers: {
				"content-type": "application/json",
				"content-encoding": "gzip",
			},
		});
	await assert.rejects(
		client.observe(observeRequest(fixture.mainPlan, 8), {
			signal: new AbortController().signal,
		}),
		/unavailable/,
	);
	assert.deepEqual(client.status(), {
		closed: false,
		busy: false,
		uncertain: true,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
});

test("v2 binding is incompatible with v1 and rejects swapped domains or PREPARED", async () => {
	const fixture = buildFixture();
	installFetch(fixture);
	const makeWitness = (kind) => {
		const client = createOperationalV2WitnessObserverClient({
			endpoint: fixture.environment[`${kind}WitnessEndpoint`],
			serviceTokenClientId: fixture.environment[`${kind}ServiceTokenClientId`],
			serviceTokenClientSecret:
				fixture.environment[`${kind}ServiceTokenClientSecret`],
			timeoutMs: 1000,
			maxResponseBytes: 16_384,
		});
		return createOperationalV2SignedWitness({
			plan: fixture[`${kind}Plan`],
			publicKey:
				kind === "main" ? mainWitnessKeys.publicKey : dlqWitnessKeys.publicKey,
			pinsBytes: Buffer.from(fixture.artifacts[`${kind}WitnessPinsBytes`]),
			...fixture.pins[kind],
			observerClient: client,
			timeoutMs: 1500,
		});
	};
	const mainWitness = makeWitness("main");
	const dlqWitness = makeWitness("dlq");
	const resolved = await resolveOperationalV2UnifiedWitnessBindings({
		mainPlan: fixture.mainPlan,
		dlqPlan: fixture.dlqPlan,
		mainWitness,
		dlqWitness,
		mainBundleBytes: fixture.artifacts.mainBundleBytes,
		dlqBundleBytes: fixture.artifacts.dlqBundleBytes,
		administrativePublicKeyPem: fixture.artifacts.administrativePublicKeyPem,
	});
	assert.equal(resolved.status, "CLOSED");
	assert.deepEqual(resolved.witnessPinsDigests, {
		main: digest(fixture.artifacts.mainWitnessPinsBytes),
		dlq: digest(fixture.artifacts.dlqWitnessPinsBytes),
	});
	assert.equal(Object.isFrozen(resolved.witnessPinsDigests), true);
	assert.throws(
		() => assertOperationalUnifiedWitnessBindings(resolved),
		/unavailable/,
	);

	installFetch(fixture, { preparedKind: "main" });
	await assert.rejects(
		createOperationalMediatorLambdaBootstrap({
			artifacts: fixture.artifacts,
			environment: fixture.environment,
		}),
		/unavailable/,
	);
	installFetch(fixture);
	await assert.rejects(
		createOperationalMediatorLambdaBootstrap({
			artifacts: {
				...fixture.artifacts,
				mainWitnessPinsBytes: fixture.artifacts.dlqWitnessPinsBytes,
				dlqWitnessPinsBytes: fixture.artifacts.mainWitnessPinsBytes,
			},
			environment: fixture.environment,
		}),
		/unavailable/,
	);
});

test("v2 witness provenance hashes the exact validated pins bytes", async () => {
	const fixture = buildFixture();
	const pinsBytes = Buffer.from(JSON.stringify(fixture.pins.main, null, 2));
	assert.notEqual(
		digest(pinsBytes),
		digest(fixture.artifacts.mainWitnessPinsBytes),
	);
	const client = createOperationalV2WitnessObserverClient({
		endpoint: fixture.environment.mainWitnessEndpoint,
		serviceTokenClientId: fixture.environment.mainServiceTokenClientId,
		serviceTokenClientSecret: fixture.environment.mainServiceTokenClientSecret,
		timeoutMs: 1000,
		maxResponseBytes: 16_384,
	});
	const witness = createOperationalV2SignedWitness({
		plan: fixture.mainPlan,
		publicKey: mainWitnessKeys.publicKey,
		pinsBytes,
		...fixture.pins.main,
		observerClient: client,
		timeoutMs: 1500,
	});
	assert.deepEqual(operationalV2SignedWitnessProvenance(witness), {
		pinsDigest: digest(pinsBytes),
	});
	assert.equal(
		Object.isFrozen(operationalV2SignedWitnessProvenance(witness)),
		true,
	);
	await witness.closeAndWait();

	const mismatchedClient = createOperationalV2WitnessObserverClient({
		endpoint: fixture.environment.mainWitnessEndpoint,
		serviceTokenClientId: fixture.environment.mainServiceTokenClientId,
		serviceTokenClientSecret: fixture.environment.mainServiceTokenClientSecret,
		timeoutMs: 1000,
		maxResponseBytes: 16_384,
	});
	assert.throws(
		() =>
			createOperationalV2SignedWitness({
				plan: fixture.mainPlan,
				publicKey: mainWitnessKeys.publicKey,
				pinsBytes: fixture.artifacts.mainWitnessPinsBytes,
				...fixture.pins.main,
				witnessId: "different-witness-v2",
				observerClient: mismatchedClient,
				timeoutMs: 1500,
			}),
		/unavailable/,
	);
	await mismatchedClient.closeAndWait();
});

test("tampered ledger, crossed token, generation and certificate divergence remain closed", async () => {
	const fixture = buildFixture();
	for (const mutation of [
		{ tamperLedgerKind: "main" },
		{ tamperAuthorizationKind: "main" },
		{ tamperStateKind: "main" },
	]) {
		installFetch(fixture, mutation);
		await assert.rejects(
			createOperationalMediatorLambdaBootstrap({
				artifacts: fixture.artifacts,
				environment: fixture.environment,
			}),
			/unavailable/,
		);
	}
	installFetch(fixture);
	await assert.rejects(
		createOperationalMediatorLambdaBootstrap({
			artifacts: fixture.artifacts,
			environment: {
				...fixture.environment,
				mainServiceTokenClientId: access.dlq.id,
				dlqServiceTokenClientId: access.main.id,
			},
		}),
		/unavailable/,
	);
	const divergent = buildFixture({ dlqGeneration: "other-generation" });
	installFetch(divergent);
	await assert.rejects(
		createOperationalMediatorLambdaBootstrap({
			artifacts: divergent.artifacts,
			environment: divergent.environment,
		}),
		/unavailable/,
	);
	const certificateDivergent = buildFixture({
		mainCertificateSha256: "9".repeat(64),
	});
	installFetch(certificateDivergent);
	await assert.rejects(
		createOperationalMediatorLambdaBootstrap({
			artifacts: certificateDivergent.artifacts,
			environment: certificateDivergent.environment,
		}),
		/unavailable/,
	);
});

test("lost response retries with a new challenge and a replayed challenge is rejected", async () => {
	const fixture = buildFixture();
	installFetch(fixture, { loseFirst: true });
	await assert.rejects(
		createOperationalMediatorLambdaBootstrap({
			artifacts: fixture.artifacts,
			environment: fixture.environment,
		}),
		/unavailable/,
	);
	installFetch(fixture);
	const recovered = await createOperationalMediatorLambdaBootstrap({
		artifacts: fixture.artifacts,
		environment: fixture.environment,
	});
	assert.equal(recovered.status().capability, "CLOSED");

	installFetch(fixture, { replayChallenge: true });
	const client = createOperationalV2WitnessObserverClient({
		endpoint: fixture.environment.mainWitnessEndpoint,
		serviceTokenClientId: fixture.environment.mainServiceTokenClientId,
		serviceTokenClientSecret: fixture.environment.mainServiceTokenClientSecret,
		timeoutMs: 1000,
		maxResponseBytes: 16_384,
	});
	const witness = createOperationalV2SignedWitness({
		plan: fixture.mainPlan,
		publicKey: mainWitnessKeys.publicKey,
		pinsBytes: Buffer.from(fixture.artifacts.mainWitnessPinsBytes),
		...fixture.pins.main,
		observerClient: client,
		timeoutMs: 1500,
	});
	await witness.observe(fixture.mainPlan.operationId);
	await assert.rejects(
		witness.observe(fixture.mainPlan.operationId),
		/unavailable/,
	);
	assert.equal(witness.status().uncertain, true);

	let call = 0;
	globalThis.fetch = async (_url, init) => {
		const request = JSON.parse(init.body);
		const body = JSON.stringify(
			signedObservation(
				{
					kind: "main",
					plan: fixture.mainPlan,
					pins: fixture.pins.main,
					keys: mainWitnessKeys,
				},
				request,
				{ version: call++ === 0 ? "4" : "3" },
			),
		);
		return new Response(body, {
			status: 200,
			headers: {
				"content-type": "application/json",
				"content-length": String(Buffer.byteLength(body)),
			},
		});
	};
	const monotonicClient = createOperationalV2WitnessObserverClient({
		endpoint: fixture.environment.mainWitnessEndpoint,
		serviceTokenClientId: fixture.environment.mainServiceTokenClientId,
		serviceTokenClientSecret: fixture.environment.mainServiceTokenClientSecret,
		timeoutMs: 1000,
		maxResponseBytes: 16_384,
	});
	const monotonicWitness = createOperationalV2SignedWitness({
		plan: fixture.mainPlan,
		publicKey: mainWitnessKeys.publicKey,
		pinsBytes: Buffer.from(fixture.artifacts.mainWitnessPinsBytes),
		...fixture.pins.main,
		observerClient: monotonicClient,
		timeoutMs: 1500,
	});
	await monotonicWitness.observe(fixture.mainPlan.operationId);
	await assert.rejects(
		monotonicWitness.observe(fixture.mainPlan.operationId),
		/unavailable/,
	);
	assert.equal(monotonicWitness.status().witnessVersion, "4");
});

test("ObservedClosed reads exactly eight administrative keys between two descriptions and never opens gates", async () => {
	const fixture = buildFixture();
	const bindings = await resolveFixtureBindings(fixture);
	const run = (client) =>
		observeOperationalV2DynamoClosed({
			client,
			bindings,
			mainBundleBytes: fixture.artifacts.mainBundleBytes,
			dlqBundleBytes: fixture.artifacts.dlqBundleBytes,
			administrativePublicKeyPem: fixture.artifacts.administrativePublicKeyPem,
			timeoutMs: 1000,
		});
	const client = dynamoClient(fixture);
	assert.deepEqual(await run(client), {
		status: "DYNAMO_OBSERVED_CLOSED",
		uncertain: false,
		tableDescriptionMatchedBeforeAndAfter: true,
		physicalTableBound: false,
		administrativeRootsObserved: true,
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
	assert.deepEqual(
		client.calls.map((call) => call.constructor.name),
		["DescribeTableCommand", "TransactGetItemsCommand", "DescribeTableCommand"],
	);
	for (const mutation of [
		{ phaseAt: 0, phase: "ACTIVE" },
		{ phaseAt: 4, phase: "RETIRED" },
		{ missingAt: 3 },
		{ swapLedgers: true },
		{ extraResponse: true },
		{ afterTable: { TableId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee" } },
	]) {
		const observation = await run(dynamoClient(fixture, mutation));
		assert.equal(observation.status, "UNCERTAIN");
		assert.equal(observation.uncertain, true);
		assert.equal(observation.clean, false);
		assert.equal(observation.recoveryReady, false);
	}
});

test("ObservedClosed timeout aborts the transaction and a late response cannot authorize", async () => {
	const fixture = buildFixture();
	const bindings = await resolveFixtureBindings(fixture);
	const valid = dynamoClient(fixture);
	const calls = [];
	let transactionSignal;
	const client = {
		async send(command, options) {
			calls.push(command.constructor.name);
			if (command.constructor.name === "DescribeTableCommand")
				return tableDescription();
			transactionSignal = options.abortSignal;
			return new Promise((resolve) => {
				setTimeout(() => resolve(valid.send(command)), 30);
			});
		},
	};
	const observation = await observeOperationalV2DynamoClosed({
		client,
		bindings,
		mainBundleBytes: fixture.artifacts.mainBundleBytes,
		dlqBundleBytes: fixture.artifacts.dlqBundleBytes,
		administrativePublicKeyPem: fixture.artifacts.administrativePublicKeyPem,
		timeoutMs: 10,
	});
	assert.equal(observation.status, "UNCERTAIN");
	assert.equal(observation.administrativeRootsObserved, false);
	assert.equal(observation.production, false);
	assert.equal(transactionSignal.aborted, true);
	assert.deepEqual(calls, ["DescribeTableCommand", "TransactGetItemsCommand"]);
	await new Promise((resolve) => setTimeout(resolve, 35));
	assert.equal(observation.status, "UNCERTAIN");
});

test("ObservedClosed bootstrap binds the exact table ARN but remains canonical 503", async () => {
	const fixture = buildFixture();
	installFetch(fixture);
	let observed = 0;
	const observation = Object.freeze({
		status: "DYNAMO_OBSERVED_CLOSED",
		uncertain: false,
		tableDescriptionMatchedBeforeAndAfter: true,
		physicalTableBound: false,
		administrativeRootsObserved: true,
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
	const environment = {
		...fixture.environment,
		authorityTableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,
	};
	const bootstrap = await createObservedClosedMediatorLambdaBootstrap(
		{ artifacts: fixture.artifacts, environment },
		async (input) => {
			observed += 1;
			assert.equal(input.timeoutMs, 5000);
			return observation;
		},
	);
	assert.equal(observed, 1);
	assert.equal(bootstrap.status().phase, "ObservedClosed");
	assert.deepEqual(bootstrap.status().dynamoObservation, observation);
	assert.deepEqual(await bootstrap.handler({}), {
		statusCode: 503,
		headers: {
			"content-type": "application/json",
			"cache-control": "no-store",
		},
		body: '{"error":"unavailable"}',
	});
	installFetch(fixture);
	await assert.rejects(
		createObservedClosedMediatorLambdaBootstrap(
			{
				artifacts: fixture.artifacts,
				environment: {
					...environment,
					authorityTableArn:
						"arn:aws:dynamodb:us-east-2:620444453976:table/other",
				},
			},
			async () => observation,
		),
		/unavailable/,
	);
});

test("AttestedClosed uses a distinct route and binds a fresh response to every digest", async () => {
	const fixture = buildFixture();
	installFetch(fixture);
	const witnessFetch = globalThis.fetch;
	let witnessCalls = 0;
	globalThis.fetch = (...args) => {
		witnessCalls += 1;
		return witnessFetch(...args);
	};
	const observation = Object.freeze({
		status: "DYNAMO_OBSERVED_CLOSED",
		uncertain: false,
		tableDescriptionMatchedBeforeAndAfter: true,
		physicalTableBound: false,
		administrativeRootsObserved: true,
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
	const environment = {
		...fixture.environment,
		authorityTableArn: `arn:aws:dynamodb:${table.region}:${table.account}:table/${table.tableName}`,
	};
	let dynamoCalls = 0;
	const bootstrap = await createAttestedClosedMediatorLambdaBootstrap(
		{ artifacts: fixture.artifacts, environment },
		async () => {
			dynamoCalls += 1;
			return observation;
		},
	);
	assert.equal(dynamoCalls, 1);
	assert.equal(witnessCalls, 2);
	const host = hostIdentity(fixture);
	const { request, event } = attestedEvent(host);
	const response = await bootstrap.handler(event);
	assert.equal(response.statusCode, 200);
	assert.equal(dynamoCalls, 2);
	assert.equal(witnessCalls, 4);
	const responseBody = JSON.parse(response.body);
	const expectedEvidence = Object.fromEntries(
		[
			"mainWitnessDigest",
			"dlqWitnessDigest",
			"mainRootDigest",
			"dlqRootDigest",
			"mainBindingDigest",
			"dlqBindingDigest",
			"tableDigest",
			"dynamoObservationDigest",
		].map((field) => [field, responseBody[field]]),
	);
	const attestation = captureOperationalAttestedClosedResponse(
		responseBody,
		request,
		expectedEvidence,
	);
	for (const field of [
		"mainWitnessDigest",
		"dlqWitnessDigest",
		"mainRootDigest",
		"dlqRootDigest",
		"mainBindingDigest",
		"dlqBindingDigest",
		"tableDigest",
		"dynamoObservationDigest",
	])
		assert.match(attestation[field], /^[0-9a-f]{64}$/);
	assert.equal(attestation.authorityObserved, true);
	assert.equal(attestation.productionReady, false);
	assert.deepEqual(attestation.dynamoObservation, observation);
	for (const field of Object.keys(expectedEvidence)) {
		const tampered = {
			...responseBody,
			[field]:
				responseBody[field] === "0".repeat(64)
					? "1".repeat(64)
					: "0".repeat(64),
		};
		assert.throws(
			() =>
				captureOperationalAttestedClosedResponse(
					tampered,
					request,
					expectedEvidence,
				),
			/unavailable/,
			field,
		);
	}
	for (const field of Object.keys(observation)) {
		const tampered = {
			...responseBody,
			dynamoObservation: {
				...responseBody.dynamoObservation,
				[field]:
					typeof responseBody.dynamoObservation[field] === "boolean"
						? !responseBody.dynamoObservation[field]
						: "UNCERTAIN",
			},
		};
		assert.throws(
			() =>
				captureOperationalAttestedClosedResponse(
					tampered,
					request,
					expectedEvidence,
				),
			/unavailable/,
			field,
		);
	}
	const next = attestedEvent(host, 42);
	assert.throws(
		() =>
			captureOperationalAttestedClosedResponse(
				responseBody,
				next.request,
				expectedEvidence,
			),
		/unavailable/,
		"an old response cannot satisfy a new challenge",
	);
	assert.throws(
		() =>
			captureOperationalAttestedClosedResponse(
				responseBody,
				request,
				expectedEvidence,
				Date.parse(responseBody.validUntil),
			),
		/unavailable/,
		"an expired lease is rejected",
	);
	assert.equal((await bootstrap.handler(event)).statusCode, 200);
	assert.equal(dynamoCalls, 3);
	assert.equal(witnessCalls, 6);
	assert.equal((await bootstrap.handler(next.event)).statusCode, 200);
	assert.equal(dynamoCalls, 4);
	assert.equal(witnessCalls, 8);
	const coldDuplicate = await createAttestedClosedMediatorLambdaBootstrap(
		{ artifacts: fixture.artifacts, environment },
		async () => {
			dynamoCalls += 1;
			return observation;
		},
	);
	assert.equal((await coldDuplicate.handler(event)).statusCode, 200);
	assert.equal(coldDuplicate.status().authorityCurrent, false);
	assert.equal(coldDuplicate.status().productionReady, false);
	const legacy = preflightEvent(host, { challengeByte: 42 });
	assert.equal(legacy.rawPath, closedMediatorPreflightPath);
	assert.equal((await bootstrap.handler(legacy)).statusCode, 503);
	assert.equal(bootstrap.status().phase, "AttestedClosed");
});

test("shared witness verification authenticates data without minting a capability", () => {
	const fixture = buildFixture();
	const request = observeRequest(fixture.mainPlan, 61);
	const item = {
		kind: "main",
		plan: fixture.mainPlan,
		pins: fixture.pins.main,
		keys: mainWitnessKeys,
	};
	const base = {
		raw: signedObservation(item, request),
		publicKey: mainWitnessKeys.publicKey,
		pins: fixture.pins.main,
		plan: fixture.mainPlan,
		canonicalPlan: Buffer.from(JSON.stringify(fixture.mainPlan)),
		challenge: request.challenge,
	};
	const verified = verifyOperationalV2WitnessObservation(base);
	assert.equal(verified.observation.state.state, "RESOLVED");
	assert.throws(
		() => assertOperationalV2SignedWitness(verified),
		/unavailable/,
	);
	assert.throws(
		() => assertOperationalV2SignedWitness(verified.observation),
		/unavailable/,
	);
	for (const patch of [
		{ publicKey: dlqWitnessKeys.publicKey },
		{ challenge: Buffer.alloc(32, 62).toString("base64url") },
		{ pins: fixture.pins.dlq },
		{ raw: signedObservation(item, request, { tamperLedger: true }) },
		{ raw: { ...base.raw, send: true } },
		{ canonicalPlan: Buffer.from(JSON.stringify(fixture.dlqPlan)) },
	])
		assert.throws(() =>
			verifyOperationalV2WitnessObservation({ ...base, ...patch }),
		);
	const withFloor = {
		...base,
		previousObservation: verified.observation,
		previousStateBytes: verified.stateBytes,
	};
	for (const patch of [
		{ version: "2" },
		{ version: "3", ledgerDigest: "0".repeat(64) },
		{ version: "4", state: "PREPARED" },
	])
		assert.throws(() =>
			verifyOperationalV2WitnessObservation({
				...withFloor,
				raw: signedObservation(item, request, patch),
			}),
		);
	assert.equal(
		verifyOperationalV2WitnessObservation({
			...withFloor,
			raw: signedObservation(item, request, { version: "4" }),
		}).observation.head.witnessVersion,
		"4",
	);
});
