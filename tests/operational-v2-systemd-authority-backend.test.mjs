import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { deriveOperationalV2AuthorityIdentity } from "../server/intake/operational-v2-authority-protocol.mjs";
import { createOperationalV2MediatorTransport } from "../server/intake/operational-v2-mediator-transport.mjs";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";
import { createOperationalV2SystemdAuthorityBackend } from "./helpers/operational-v2-systemd-authority-backend.mjs";

for (const lostConfirmation of [false, true]) {
	test(`systemd mTLS confirms and rejects stale CAS (lost confirmation: ${lostConfirmation})`, async () => {
		const directory = mkdtempSync(join(tmpdir(), "posta-systemd-authority-"));
		const savedEnv = {
			NODE_ENV: process.env.NODE_ENV,
			AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
		};
		let server;
		let transport;
		try {
			process.env.NODE_ENV = "production";
			process.env.AWS_LAMBDA_FUNCTION_NAME = "posta-systemd-authority-test";
			const key = join(directory, "key.pem");
			const cert = join(directory, "cert.pem");
			execFileSync(
				"openssl",
				[
					"req",
					"-x509",
					"-newkey",
					"rsa:2048",
					"-nodes",
					"-days",
					"1",
					"-keyout",
					key,
					"-out",
					cert,
					"-subj",
					"/CN=localhost",
					"-addext",
					"subjectAltName=DNS:localhost",
				],
				{ stdio: "ignore" },
			);
			const keyBytes = readFileSync(key);
			const certBytes = readFileSync(cert);
			const authority = await createOperationalV2AuthorityFixture({
				certificateSha256: new X509Certificate(certBytes).fingerprint256
					.replaceAll(":", "")
					.toLowerCase(),
			});
			server = await createOperationalV2SystemdAuthorityBackend({
				authority,
				pki: { keyBytes, certBytes },
				host: "127.0.0.1",
				port: 0,
				dropFirstConfirmationResponse: lostConfirmation,
			});
			const identity = deriveOperationalV2AuthorityIdentity(authority);
			const createTransport = () =>
				createOperationalV2MediatorTransport({
					origin: `https://localhost:${server.address.port}`,
					apiId: authority.identity.apiId,
					privateKey: createPrivateKey(keyBytes),
					certificatePem: certBytes.toString(),
					serverCaPem: certBytes.toString(),
					timeoutMs: 1000,
					identity,
				});
			transport = createTransport();
			const exchange = (method, payload) =>
				transport.exchange(
					method,
					JSON.stringify({
						protocol: "POSTA_AUTHORITY_RPC_V2",
						requestId: randomUUID(),
						identity,
						payload,
					}),
				);
			const genesis = authority.verifiedHandover.payload.newGenesis;
			const base = {
				operationId: "systemd-consent-test",
				operationType: "nonce",
				expectedVersion: genesis.version,
				previousCommitment: genesis.commitment,
				previousPosition: genesis.position,
			};
			assert.equal(
				(
					await exchange("observeHead", {
						expectedVersion: genesis.version,
						previousPosition: genesis.position,
						previousCommitment: genesis.commitment,
					})
				).result.remoteState,
				"CONFIRMED",
			);
            assert.equal((await exchange("observeFinalization", {
              expectedVersion:genesis.version,previousPosition:genesis.position,previousCommitment:genesis.commitment,
            })).result.remoteState,"CONFIRMED");
			await exchange("reserve", base);
			assert.equal(
				(await exchange("observe", base)).result.remoteState,
				"PREPARED",
			);
			const committed = {
				...base,
				position: "1",
				nextCommitment: "5".repeat(64),
			};
            assert.equal((await exchange("observeFinalizationPrepared",committed)).result.remoteState,"PREPARED");
			if (lostConfirmation) {
				await assert.rejects(exchange("confirm", committed), /unavailable/);
				assert.equal(server.status().droppedConfirmations, 1);
				await transport.closeAndWait();
				transport = createTransport();
			} else await exchange("confirm", committed);
			assert.equal(
				(await exchange("observe", committed)).result.remoteState,
				"CONFIRMED",
			);
            assert.equal((await exchange("observeFinalization", {
              expectedVersion:String(BigInt(genesis.version)+2n),previousPosition:"1",previousCommitment:committed.nextCommitment,
            })).result.remoteState,"CONFIRMED");
			await assert.rejects(
				exchange("reserve", { ...base, operationId: "stale-operation" }),
				/unavailable/,
			);
			assert.equal(server.status().position, "1");
			assert.equal(server.status().state, "CONFIRMED");
			assert.equal(server.status().requests, 9);
		} finally {
			if (transport) await transport.closeAndWait();
			if (server) await server.close();
			for (const [key, value] of Object.entries(savedEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(directory, { recursive: true, force: true });
		}
	});
}
