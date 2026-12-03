import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	DescribeTableCommand,
	TransactGetItemsCommand,
	TransactWriteItemsCommand,
} from "@aws-sdk/client-dynamodb";
import { operationalAuthorityGenerationRecordBytes } from "../server/intake/operational-authority-handover-closed-contract.mjs";
import { deriveOperationalV2AuthorityIdentity } from "../server/intake/operational-v2-authority-protocol.mjs";
import { createOperationalV2MediatorComposition } from "../server/intake/operational-v2-mediator-runtime.mjs";
import { createOperationalV2MediatorTransport } from "../server/intake/operational-v2-mediator-transport.mjs";
import { singleAttemptRetryStrategy } from "../server/intake/single-attempt-retry.mjs";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const previousLambdaName = process.env.AWS_LAMBDA_FUNCTION_NAME;
process.env.NODE_ENV = "production";
process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-transport-fixture";

const h = (character) => character.repeat(64);
const delay = (milliseconds) =>
	new Promise((resolve) => setTimeout(resolve, milliseconds));

function description(fixture) {
	const { table } = fixture.identity;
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
		},
	};
}

function makeClient(fixture) {
	const main = fixture.bindings.main;
	const identity = fixture.identity;
	const stateKey = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: "STATE" },
	};
	const rootKey = {
		pk: { S: `FRESHROOT#${identity.installationId}#STORE#main` },
		sk: { S: "MEDIATOR_BINDING" },
	};
	const generationKey = {
		pk: { S: `INSTALL#${identity.installationId}#STORE#main` },
		sk: { S: `GENV2#${identity.generationId}` },
	};
	const genesis = fixture.verifiedHandover.payload.newGenesis;
	const state = {
		...stateKey,
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		version: { N: genesis.version },
		position: { N: genesis.position },
		commitment: { S: genesis.commitment },
		state: { S: "CONFIRMED" },
	};
	const root = {
		...rootKey,
		protocol: { N: "1" },
		installation_id: { S: identity.installationId },
		store_id: { S: "main" },
		generation_id: { S: main.identity.generationId },
		epoch_id: { S: main.identity.epochId },
		root_version: { N: main.expectedRootVersion },
		binding_digest: { S: main.expectedBindingDigest },
		phase: { S: "ACTIVE" },
	};
	const recordBytes = operationalAuthorityGenerationRecordBytes(
		fixture.verifiedHandover.payload,
		true,
	).toString("utf8");
	const generation = {
		...generationKey,
		protocol: { N: "2" },
		record_bytes: { S: recordBytes },
		record_sha256: {
			S: createHash("sha256").update(recordBytes).digest("hex"),
		},
	};
	let ledger;
	const calls = [];
	const client = {
		config: { retryStrategy: async () => singleAttemptRetryStrategy },
		async send(command) {
			calls.push(command);
			if (command instanceof DescribeTableCommand) return description(fixture);
			if (command instanceof TransactGetItemsCommand) {
				return {
					$metadata: { httpStatusCode: 200 },
					Responses: command.input.TransactItems.map(({ Get }) => {
						const sk = Get.Key.sk.S;
						if (sk === "STATE") return { Item: structuredClone(state) };
						if (sk.startsWith("OP#"))
							return ledger ? { Item: structuredClone(ledger) } : {};
						if (sk === "MEDIATOR_BINDING")
							return { Item: structuredClone(root) };
						if (sk.startsWith("GENV2#"))
							return { Item: structuredClone(generation) };
						return {};
					}),
				};
			}
			assert.ok(command instanceof TransactWriteItemsCommand);
			assert.equal(
				command.input.TransactItems.filter((item) => item.ConditionCheck)
					.length,
				2,
			);
			for (const action of command.input.TransactItems.filter(
				(item) => item.Update,
			)) {
				const update = action.Update;
				const values = update.ExpressionAttributeValues;
				const stateToken = /#state = :(confirmed|cancelling|prepared)/.exec(
					update.UpdateExpression,
				)?.[1];
				if (update.Key.sk.S === "STATE") {
					state.state = stateToken ? values[`:${stateToken}`] : state.state;
					state.version = values[":next"] ?? state.version;
					state.position = values[":position"] ?? state.position;
					state.commitment = values[":commitment"] ?? state.commitment;
					if (update.UpdateExpression.includes("REMOVE operation_id"))
						delete state.operation_id;
					else if (values[":operation"])
						state.operation_id = values[":operation"];
				} else {
					ledger = {
						...ledger,
						state:
							values[":confirmed"] ?? values[":cancelling"] ?? ledger?.state,
						position: values[":position"] ?? ledger?.position,
						commitment: values[":commitment"] ?? ledger?.commitment,
					};
				}
			}
			const put = command.input.TransactItems.find((item) => item.Put)?.Put;
			if (put) ledger = structuredClone(put.Item);
			return { $metadata: { httpStatusCode: 200 } };
		},
	};
	return { client, calls, state: () => state, ledger: () => ledger };
}

function createCertificateChain() {
	const directory = mkdtempSync(join(tmpdir(), "posta-v2-transport-cert-"));
	const caKey = join(directory, "ca.key");
	const caCert = join(directory, "ca.crt");
	const serverKey = join(directory, "server.key");
	const serverCsr = join(directory, "server.csr");
	const serverCert = join(directory, "server.crt");
	const clientKey = join(directory, "client.key");
	const clientCsr = join(directory, "client.csr");
	const clientCert = join(directory, "client.crt");
	const serverExt = join(directory, "server.ext");
	const clientExt = join(directory, "client.ext");
	writeFileSync(
		serverExt,
		"subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n",
	);
	writeFileSync(clientExt, "extendedKeyUsage=clientAuth\n");
	const run = (args) => execFileSync("openssl", args, { stdio: "ignore" });
	run([
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		caKey,
		"-out",
		caCert,
		"-days",
		"1",
		"-subj",
		"/CN=posta-v2-test-ca",
	]);
	run([
		"req",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		serverKey,
		"-out",
		serverCsr,
		"-subj",
		"/CN=localhost",
	]);
	run([
		"x509",
		"-req",
		"-in",
		serverCsr,
		"-CA",
		caCert,
		"-CAkey",
		caKey,
		"-CAcreateserial",
		"-out",
		serverCert,
		"-days",
		"1",
		"-sha256",
		"-extfile",
		serverExt,
	]);
	run([
		"req",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		clientKey,
		"-out",
		clientCsr,
		"-subj",
		"/CN=posta-v2-client",
	]);
	run([
		"x509",
		"-req",
		"-in",
		clientCsr,
		"-CA",
		caCert,
		"-CAkey",
		caKey,
		"-CAcreateserial",
		"-out",
		clientCert,
		"-days",
		"1",
		"-sha256",
		"-extfile",
		clientExt,
	]);
	const certificatePem = readFileSync(clientCert, "utf8");
	return {
		directory,
		caPem: readFileSync(caCert, "utf8"),
		serverPem: readFileSync(serverCert, "utf8"),
		serverKey: readFileSync(serverKey),
		certificatePem,
		privateKey: createPrivateKey(readFileSync(clientKey)),
		certificateSha256: new X509Certificate(certificatePem).fingerprint256
			.replaceAll(":", "")
			.toLowerCase(),
	};
}

function pemFromRaw(raw) {
	const base64 = raw.toString("base64");
	return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
}

function requestBody(fixture, method, payload, requestId) {
	const identity = deriveOperationalV2AuthorityIdentity({
		bindings: fixture.bindings,
		verifiedHandover: fixture.verifiedHandover,
	});
	return {
		protocol: "POSTA_AUTHORITY_RPC_V2",
		requestId,
		identity,
		payload,
		method,
	};
}

async function compositionAndServer({
	certificate,
	fixture,
	simulated,
	responseMode = "normal",
	delayMs = 0,
	responseGate = null,
	transportTimeoutMs = 500,
}) {
	const composition = createOperationalV2MediatorComposition({
		client: simulated.client,
		bindings: fixture.bindings,
		verifiedHandover: fixture.verifiedHandover,
		timeoutMs: 1000,
		assertDispatchAllowed: () => true,
	});
	let requests = 0;
	let signalRequestStarted;
	const requestStarted = new Promise((resolve) => {
		signalRequestStarted = resolve;
	});
	const server = createServer(
		{
			key: certificate.serverKey,
			cert: certificate.serverPem,
			ca: certificate.caPem,
			requestCert: true,
			rejectUnauthorized: true,
		},
		async (req, res) => {
			requests += 1;
			signalRequestStarted();
			const chunks = [];
			for await (const chunk of req) chunks.push(chunk);
			const body = Buffer.concat(chunks).toString("utf8");
			const rawPath = req.url;
			const peer = req.socket.getPeerCertificate(true);
			const event = {
				version: "2.0",
				rawPath,
				rawQueryString: "",
				routeKey: `POST ${rawPath}`,
				isBase64Encoded: false,
				headers: Object.fromEntries(
					Object.entries(req.headers).map(([key, value]) => [
						key.toLowerCase(),
						Array.isArray(value) ? value.join(",") : value,
					]),
				),
				requestContext: {
					accountId: fixture.identity.table.account,
					apiId: fixture.identity.apiId,
					http: { method: req.method, path: rawPath },
					authentication: {
						clientCert: { clientCertPem: pemFromRaw(peer.raw) },
					},
				},
				body,
			};
			const result = await composition.handler(event);
			if (delayMs) await delay(delayMs);
			if (responseGate) await responseGate;
			let output = result.body;
			if (responseMode === "tamperDigest" && result.statusCode === 200) {
				const parsed = JSON.parse(output);
				parsed.requestDigest = h("d");
				output = JSON.stringify(parsed);
			}
			res.writeHead(result.statusCode, {
				"content-type": result.headers["content-type"],
				"content-length": Buffer.byteLength(output),
			});
			res.end(output);
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address();
	const transport = createOperationalV2MediatorTransport({
		origin: `https://localhost:${port}`,
		apiId: fixture.identity.apiId,
		privateKey: certificate.privateKey,
		certificatePem: certificate.certificatePem,
		serverCaPem: certificate.caPem,
		timeoutMs: transportTimeoutMs,
		identity: deriveOperationalV2AuthorityIdentity(fixture),
	});
	return {
		composition,
		server,
		transport,
		requests: () => requests,
		requestStarted,
		port,
	};
}

function basePayload(fixture, operationId = "transport-operation") {
	return {
		operationId,
		operationType: "nonce",
		expectedVersion: fixture.verifiedHandover.payload.newGenesis.version,
		previousCommitment: fixture.verifiedHandover.payload.newGenesis.commitment,
		previousPosition: fixture.verifiedHandover.payload.newGenesis.position,
	};
}

async function cleanup(serverContext, certificate) {
	if (serverContext) {
		await serverContext.transport.closeAndWait().catch(() => {});
		await serverContext.composition.closeAndWait().catch(() => {});
		await new Promise((resolve) => serverContext.server.close(resolve));
	}
	rmSync(certificate.directory, { recursive: true, force: true });
}

test.after(() => {
	if (previousNodeEnv === undefined) delete process.env.NODE_ENV;
	else process.env.NODE_ENV = previousNodeEnv;
	if (previousLambdaName === undefined)
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	else process.env.AWS_LAMBDA_FUNCTION_NAME = previousLambdaName;
});

test("mTLS transport completes reserve, observe, confirm and observe", async () => {
	const certificate = createCertificateChain();
	const fixture = await createOperationalV2AuthorityFixture({
		certificateSha256: certificate.certificateSha256,
	});
	const simulated = makeClient(fixture);
	let context;
	try {
		context = await compositionAndServer({ certificate, fixture, simulated });
		const base = basePayload(fixture);
		const reserve = requestBody(
			fixture,
			"reserve",
			base,
			"11111111-1111-4111-8111-111111111111",
		);
		const reserveResult = await context.transport.exchange(
			"reserve",
			JSON.stringify({
				protocol: reserve.protocol,
				requestId: reserve.requestId,
				identity: reserve.identity,
				payload: reserve.payload,
			}),
		);
		assert.equal(reserveResult.result.remoteState, "UNCERTAIN");
		const observe = requestBody(
			fixture,
			"observe",
			base,
			"22222222-2222-4222-8222-222222222222",
		);
		const observeResult = await context.transport.exchange(
			"observe",
			JSON.stringify({
				protocol: observe.protocol,
				requestId: observe.requestId,
				identity: observe.identity,
				payload: observe.payload,
			}),
		);
		assert.equal(observeResult.result.remoteState, "PREPARED");
		const confirmed = { ...base, position: "1", nextCommitment: h("5") };
		const confirm = requestBody(
			fixture,
			"confirm",
			confirmed,
			"33333333-3333-4333-8333-333333333333",
		);
		const confirmResult = await context.transport.exchange(
			"confirm",
			JSON.stringify({
				protocol: confirm.protocol,
				requestId: confirm.requestId,
				identity: confirm.identity,
				payload: confirm.payload,
			}),
		);
		assert.equal(confirmResult.result.remoteState, "UNCERTAIN");
		const finalObserve = requestBody(
			fixture,
			"observe",
			confirmed,
			"44444444-4444-4444-8444-444444444444",
		);
		const finalResult = await context.transport.exchange(
			"observe",
			JSON.stringify({
				protocol: finalObserve.protocol,
				requestId: finalObserve.requestId,
				identity: finalObserve.identity,
				payload: finalObserve.payload,
			}),
		);
		assert.equal(finalResult.result.remoteState, "CONFIRMED");
		assert.equal(context.requests(), 4);
		assert.equal(context.transport.status().send, false);
	} finally {
		await cleanup(context, certificate);
	}
});

test("mTLS transport rejects wrong CA, hostname and client certificate", async () => {
	const certificate = createCertificateChain();
	const fixture = await createOperationalV2AuthorityFixture({
		certificateSha256: certificate.certificateSha256,
	});
	const simulated = makeClient(fixture);
	let context;
	try {
		context = await compositionAndServer({ certificate, fixture, simulated });
		const body = requestBody(
			fixture,
			"observe",
			basePayload(fixture, "transport-tls-negative"),
			"55555555-5555-4555-8555-555555555555",
		);
		const wrongCa = createCertificateChain();
		const caTransport = createOperationalV2MediatorTransport({
			origin: `https://localhost:${context.port}`,
			apiId: fixture.identity.apiId,
			privateKey: certificate.privateKey,
			certificatePem: certificate.certificatePem,
			serverCaPem: wrongCa.caPem,
			timeoutMs: 500,
			identity: deriveOperationalV2AuthorityIdentity(fixture),
		});
		await assert.rejects(
			caTransport.exchange(
				"observe",
				JSON.stringify({
					protocol: body.protocol,
					requestId: body.requestId,
					identity: body.identity,
					payload: body.payload,
				}),
			),
			/unavailable/,
		);
		await caTransport.closeAndWait();
		rmSync(wrongCa.directory, { recursive: true, force: true });
		const hostnameTransport = createOperationalV2MediatorTransport({
			origin: `https://127.0.0.1:${context.port}`,
			apiId: fixture.identity.apiId,
			privateKey: certificate.privateKey,
			certificatePem: certificate.certificatePem,
			serverCaPem: certificate.caPem,
			timeoutMs: 500,
			identity: deriveOperationalV2AuthorityIdentity(fixture),
		});
		await assert.rejects(
			hostnameTransport.exchange(
				"observe",
				JSON.stringify({
					protocol: body.protocol,
					requestId: body.requestId,
					identity: body.identity,
					payload: body.payload,
				}),
			),
			/unavailable/,
		);
		await hostnameTransport.closeAndWait();
		const wrongClient = createCertificateChain();
		const clientTransport = createOperationalV2MediatorTransport({
			origin: `https://localhost:${context.port}`,
			apiId: fixture.identity.apiId,
			privateKey: wrongClient.privateKey,
			certificatePem: wrongClient.certificatePem,
			serverCaPem: certificate.caPem,
			timeoutMs: 500,
			identity: deriveOperationalV2AuthorityIdentity(fixture),
		});
		await assert.rejects(
			clientTransport.exchange(
				"observe",
				JSON.stringify({
					protocol: body.protocol,
					requestId: body.requestId,
					identity: body.identity,
					payload: body.payload,
				}),
			),
			/unavailable/,
		);
		await clientTransport.closeAndWait();
		rmSync(wrongClient.directory, { recursive: true, force: true });
		assert.equal(context.requests(), 0);
	} finally {
		await cleanup(context, certificate);
	}
});

test("tampered response is rejected and poisons the transport", async () => {
	const certificate = createCertificateChain();
	const fixture = await createOperationalV2AuthorityFixture({
		certificateSha256: certificate.certificateSha256,
	});
	const simulated = makeClient(fixture);
	let context;
	try {
		context = await compositionAndServer({
			certificate,
			fixture,
			simulated,
			responseMode: "tamperDigest",
		});
		const body = requestBody(
			fixture,
			"observe",
			basePayload(fixture, "transport-tamper"),
			"66666666-6666-4666-8666-666666666666",
		);
		const json = JSON.stringify({
			protocol: body.protocol,
			requestId: body.requestId,
			identity: body.identity,
			payload: body.payload,
		});
		await assert.rejects(
			context.transport.exchange("observe", `${json} `),
			/unavailable/,
		);
		assert.equal(context.requests(), 0);
		await assert.rejects(
			context.transport.exchange("observe", json),
			/unavailable/,
		);
		assert.equal(context.transport.status().uncertain, true);
		const reserve = requestBody(
			fixture,
			"reserve",
			basePayload(fixture, "transport-after-tamper"),
			"77777777-7777-4777-8777-777777777777",
		);
		await assert.rejects(
			context.transport.exchange(
				"reserve",
				JSON.stringify({
					protocol: reserve.protocol,
					requestId: reserve.requestId,
					identity: reserve.identity,
					payload: reserve.payload,
				}),
			),
			/unavailable/,
		);
		assert.equal(context.requests(), 1);
	} finally {
		await cleanup(context, certificate);
	}
});

test("timeout after CAS is uncertain and never retries", async () => {
	const certificate = createCertificateChain();
	const fixture = await createOperationalV2AuthorityFixture({
		certificateSha256: certificate.certificateSha256,
	});
	const simulated = makeClient(fixture);
	let context;
	try {
		context = await compositionAndServer({
			certificate,
			fixture,
			simulated,
			delayMs: 220,
		});
		context.transport.close();
		assert.equal(context.transport.status().closed, true);
	} finally {
		await cleanup(context, certificate);
	}
	const secondCertificate = createCertificateChain();
	const secondFixture = await createOperationalV2AuthorityFixture({
		certificateSha256: secondCertificate.certificateSha256,
	});
	const secondSimulated = makeClient(secondFixture);
	let second;
	try {
		second = await compositionAndServer({
			certificate: secondCertificate,
			fixture: secondFixture,
			simulated: secondSimulated,
			delayMs: 220,
		});
		const base = basePayload(secondFixture, "transport-timeout");
		const body = requestBody(
			secondFixture,
			"reserve",
			base,
			"88888888-8888-4888-8888-888888888888",
		);
		const transport = createOperationalV2MediatorTransport({
			origin: `https://localhost:${second.port}`,
			apiId: secondFixture.identity.apiId,
			privateKey: secondCertificate.privateKey,
			certificatePem: secondCertificate.certificatePem,
			serverCaPem: secondCertificate.caPem,
			timeoutMs: 50,
			identity: deriveOperationalV2AuthorityIdentity(secondFixture),
		});
		await assert.rejects(
			transport.exchange(
				"reserve",
				JSON.stringify({
					protocol: body.protocol,
					requestId: body.requestId,
					identity: body.identity,
					payload: body.payload,
				}),
			),
			/unavailable/,
		);
		assert.equal(secondSimulated.state().state.S, "PREPARED");
		assert.equal(transport.status().uncertain, true);
		await assert.rejects(
			transport.exchange(
				"reserve",
				JSON.stringify({
					protocol: body.protocol,
					requestId: body.requestId,
					identity: body.identity,
					payload: body.payload,
				}),
			),
			/unavailable/,
		);
		assert.equal(second.requests(), 1);
		await transport.closeAndWait();
	} finally {
		await cleanup(second, secondCertificate);
	}
});

test("closeAndWait drains an active mTLS request without retry", async () => {
	const certificate = createCertificateChain();
	const fixture = await createOperationalV2AuthorityFixture({
		certificateSha256: certificate.certificateSha256,
	});
	const simulated = makeClient(fixture);
	let context;
	let releaseResponse;
	const responseGate = new Promise((resolve) => {
		releaseResponse = resolve;
	});
	try {
		context = await compositionAndServer({
			certificate,
			fixture,
			simulated,
			responseGate,
			transportTimeoutMs: 2000,
		});
		const base = basePayload(fixture, "transport-close-drain");
		const body = requestBody(
			fixture,
			"reserve",
			base,
			"99999999-9999-4999-8999-999999999999",
		);
		const json = JSON.stringify({
			protocol: body.protocol,
			requestId: body.requestId,
			identity: body.identity,
			payload: body.payload,
		});
		const pending = context.transport.exchange("reserve", json);
		await Promise.race([
			context.requestStarted,
			pending.then(
				() => { throw new Error("exchange completed before request admission"); },
				() => { throw new Error("exchange failed before request admission"); },
			),
		]);
		const status = await context.transport.closeAndWait();
		releaseResponse();
		await assert.rejects(pending, /unavailable/);
		assert.equal(status.closed, true);
		assert.equal(status.uncertain, true);
		assert.equal(context.requests(), 1);
	} finally {
		releaseResponse();
		await cleanup(context, certificate);
	}
});
