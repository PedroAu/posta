import {createCheckpointAdministrativeAwsHttpFixture} from './checkpoint-administrative-aws-http-fixture.mjs';
// Fixture-only HTTPS authority. Requests traverse mTLS, signed V2 protocol,
// the production mediator and atomic conditional state interpreter.
import { createServer } from "node:https";
import { createOperationalV2MediatorComposition } from "../../server/intake/operational-v2-mediator-runtime.mjs";
import { createOperationalV2FixtureState } from "./operational-v2-fixture-state.mjs";

export async function createOperationalV2SystemdAuthorityBackend({
	authority,
	pki,
	host,
	port,
	dropFirstConfirmationResponse = false,
}) {
	const simulated = createOperationalV2FixtureState(authority);
 const administrative = process.env.POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE === '1' ? await createCheckpointAdministrativeAwsHttpFixture(authority, simulated.client) : null;
	const composition = createOperationalV2MediatorComposition({
		client: simulated.client,
		bindings: authority.bindings,
		verifiedHandover: authority.verifiedHandover,
		timeoutMs: 1000,
		assertDispatchAllowed: () => true,
	});
	let requests = 0;
	let statusCode = null;
	let droppedConfirmations = 0;
	const methods = {};
	const server = createServer(
		{
			key: pki.keyBytes,
			cert: pki.certBytes,
			ca: pki.certBytes,
			requestCert: true,
			rejectUnauthorized: true,
		},
		async (req, res) => {
			try {
				requests += 1;
				const chunks = [];
				let size = 0;
				for await (const chunk of req) {
					size += chunk.length;
					if (size > 8192) throw new Error("fixture request too large");
					chunks.push(chunk);
				}
				const peer = req.socket.getPeerCertificate(true);
				const pem = `-----BEGIN CERTIFICATE-----\n${peer.raw
					.toString("base64")
					.match(/.{1,64}/g)
					.join("\n")}\n-----END CERTIFICATE-----\n`;
				const rawPath = req.url;
				const event = {
					version: "2.0",
					rawPath,
					rawQueryString: "",
					routeKey: `POST ${rawPath}`,
					isBase64Encoded: false,
					headers: req.headers,
					requestContext: {
						accountId: authority.identity.table.account,
						apiId: authority.identity.apiId,
						http: { method: req.method, path: rawPath },
						authentication: { clientCert: { clientCertPem: pem } },
					},
					body: Buffer.concat(chunks).toString("utf8"),
				};
				const result = await composition.handler(event);
				statusCode = result.statusCode;
				methods[rawPath] = (methods[rawPath] ?? 0) + 1;
				if (
					dropFirstConfirmationResponse &&
					droppedConfirmations === 0 &&
					rawPath === "/v2/authority/confirm" &&
					result.statusCode === 200 &&
					simulated.ledger()?.state?.S === "CONFIRMED"
				) {
					droppedConfirmations += 1;
					res.destroy();
					return;
				}
				res.writeHead(result.statusCode, {
					"content-type": result.headers["content-type"],
					"content-length": Buffer.byteLength(result.body),
				});
				res.end(result.body);
			} catch {
				res.destroy();
			}
		},
	);
	try {
		await new Promise((resolve, reject) => {
			server.once("error", reject);
			server.listen(port, host, () => {
				server.removeListener("error", reject);
				resolve();
			});
		});
	} catch (error) {
        if (administrative) await administrative.close();
		await composition.closeAndWait();
		throw error;
	}
	return Object.freeze({
		address: server.address(),
		status: () =>
			Object.freeze({
				requests,
                ...(administrative ? {administrativeReads: administrative.status()} : {}),
				statusCode,
				droppedConfirmations,
				methods: { ...methods },
				state: simulated.state.state.S,
				version: simulated.state.version.N,
				position: simulated.state.position.N,
				ledger: simulated.ledger()?.state?.S ?? null,
			}),
		async close() {
            if (administrative) await administrative.close();
			composition.close();
			await composition.closeAndWait();
			server.closeAllConnections();
			await new Promise((resolve, reject) =>
				server.close((error) => (error ? reject(error) : resolve())),
			);
		},
	});
}
