import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { deriveOperationalV2AuthorityIdentity } from "../../server/intake/operational-v2-authority-protocol.mjs";
import { createOperationalV2MediatorComposition } from "../../server/intake/operational-v2-mediator-runtime.mjs";
import { createOperationalV2FixtureState } from "../helpers/operational-v2-fixture-state.mjs";
import { createOperationalV2AuthorityFixture } from "../helpers/operational-v2-authority-fixture.mjs";

process.env.NODE_ENV = "production";
process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-v2-dispatch-fixture";
const required = (name) => {
	const value = process.env[name];
	if (!value) throw new Error(`missing ${name}`);
	return value;
};
const h = (value) => value.repeat(64);
const clientCertPem = readFileSync(required("POSTA_CLIENT_CERT"), "utf8");
const certificateSha256 = new X509Certificate(clientCertPem).fingerprint256
	.replaceAll(":", "")
	.toLowerCase();
const fixture = await createOperationalV2AuthorityFixture({
	certificateSha256,
});
const identity = deriveOperationalV2AuthorityIdentity(fixture);

function pemFromRaw(raw) {
	const base64 = raw.toString("base64");
	return `-----BEGIN CERTIFICATE-----\n${base64.match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
}

const simulated = createOperationalV2FixtureState(fixture);
const composition = createOperationalV2MediatorComposition({
	client: simulated.client,
	bindings: fixture.bindings,
	verifiedHandover: fixture.verifiedHandover,
	timeoutMs: 1000,
	assertDispatchAllowed: () => true,
});
const statePath = required("POSTA_SERVER_STATE");
let requestCount = 0;
const server = createServer(
	{
		key: readFileSync(required("POSTA_SERVER_KEY")),
		cert: readFileSync(required("POSTA_SERVER_CERT")),
		ca: readFileSync(required("POSTA_SERVER_CA")),
		requestCert: true,
		rejectUnauthorized: true,
	},
	async (req, res) => {
		requestCount += 1;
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
				authentication: { clientCert: { clientCertPem: pemFromRaw(peer.raw) } },
			},
			body,
		};
		const result = await composition.handler(event);
		writeFileSync(
			statePath,
			JSON.stringify({
				requests: requestCount,
				statusCode: result.statusCode,
				state: simulated.state.state.S,
				version: simulated.state.version.N,
				position: simulated.state.position.N,
				ledger: simulated.ledger()?.state?.S ?? null,
			}),
		);
		let requestId;
		try {
			requestId = JSON.parse(body).requestId;
		} catch {
			requestId = undefined;
		}
		if (
			process.env.POSTA_DROP_REQUEST_ID &&
			requestId === process.env.POSTA_DROP_REQUEST_ID
		) {
			res.destroy();
			return;
		}
		const output = result.body;
		res.writeHead(result.statusCode, {
			"content-type": result.headers["content-type"],
			"content-length": Buffer.byteLength(output),
		});
		res.end(output);
	},
);
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const transportSha256 = createHash("sha256")
	.update(readFileSync(required("POSTA_TRANSPORT_BUNDLE")))
	.digest("hex");
const anchor = {
	protocol: "POSTA_AUTHORITY_V2_DISPATCH_ANCHOR_V2",
	...identity,
	tableId: fixture.identity.table.tableId,
	handoverDigest: h("1"),
	mainWitnessDigest: h("2"),
	dlqWitnessDigest: h("3"),
	certificateSha256,
	transportSha256,
	nodeRuntimeSha256: createHash("sha256")
		.update(readFileSync(required("POSTA_NODE_PATH")))
		.digest("hex"),
};
const config = {
	origin: `https://localhost:${port}`,
	apiId: fixture.identity.apiId,
	timeoutMs: 500,
	identity,
	certificateSha256,
};
writeFileSync(required("POSTA_ANCHOR"), JSON.stringify(anchor));
writeFileSync(required("POSTA_LEDGER_KEY"), randomBytes(32));
writeFileSync(required("POSTA_TRANSPORT_CONFIG"), JSON.stringify(config));
for (const path of [
	required("POSTA_ANCHOR"),
	required("POSTA_LEDGER_KEY"),
	required("POSTA_TRANSPORT_CONFIG"),
])
	chmodSync(path, 0o400);
writeFileSync(
	required("POSTA_READY"),
	JSON.stringify({
		port,
		identity,
		request: {
			protocol: "POSTA_AUTHORITY_RPC_V2",
			requestId: "11111111-1111-4111-8111-111111111111",
			identity,
			payload: {
				operationId: "dispatch-integration",
				operationType: "nonce",
				expectedVersion: fixture.verifiedHandover.payload.newGenesis.version,
				previousCommitment:
					fixture.verifiedHandover.payload.newGenesis.commitment,
				previousPosition: fixture.verifiedHandover.payload.newGenesis.position,
			},
		},
	}),
);
const shutdown = async () => {
	composition.close();
	await composition.closeAndWait().catch(() => {});
	await new Promise((resolve) => server.close(resolve));
};
process.once("SIGTERM", () => void shutdown().finally(() => process.exit(0)));
process.once("SIGINT", () => void shutdown().finally(() => process.exit(0)));
await new Promise(() => {});
