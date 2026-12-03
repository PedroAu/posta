import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	constants,
	createHash,
	createPublicKey,
	verify,
	X509Certificate,
} from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
	captureClosedMediatorPreflightRequest,
	closedMediatorPreflightPath,
	closedMediatorPreflightSigningBytes,
	performClosedMediatorPreflight,
} from "../server/intake/closed-mediator-preflight.mjs";

function certificates() {
	const directory = mkdtempSync(join(tmpdir(), "posta-closed-preflight-"));
	const caKey = join(directory, "ca.key");
	const ca = join(directory, "ca.crt");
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
			ca,
			"-days",
			"30",
			"-subj",
			"/CN=fixture-ca",
			"-addext",
			"basicConstraints=critical,CA:TRUE",
			"-addext",
			"keyUsage=critical,keyCertSign,cRLSign",
		],
		{ stdio: "ignore" },
	);
	const serverKey = join(directory, "server.key");
	const serverCsr = join(directory, "server.csr");
	const serverCert = join(directory, "server.crt");
	const extensions = join(directory, "server.ext");
	writeFileSync(
		extensions,
		"subjectAltName=DNS:localhost\nextendedKeyUsage=serverAuth\n",
	);
	execFileSync(
		"openssl",
		[
			"req",
			"-new",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-keyout",
			serverKey,
			"-out",
			serverCsr,
			"-subj",
			"/CN=localhost",
		],
		{ stdio: "ignore" },
	);
	execFileSync(
		"openssl",
		[
			"x509",
			"-req",
			"-in",
			serverCsr,
			"-CA",
			ca,
			"-CAkey",
			caKey,
			"-CAcreateserial",
			"-out",
			serverCert,
			"-days",
			"30",
			"-extfile",
			extensions,
		],
		{ stdio: "ignore" },
	);
	const issued = join(directory, "client");
	execFileSync(
		"python3",
		[
			"scripts/issue-mediator-client-cert.py",
			"--ca-cert",
			ca,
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
	return {
		directory,
		ca: readFileSync(ca, "utf8"),
		serverKey: readFileSync(serverKey),
		serverCert: readFileSync(serverCert, "utf8"),
		clientKey: readFileSync(join(issued, "client.key")),
		clientCert: readFileSync(join(issued, "client.crt"), "utf8"),
	};
}

function identity(fixture) {
	return Object.freeze({
		installationId: "install-v2",
		generationId: "generation-v2",
		epochId: "epoch-v2",
		sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
		apiId: "abcde",
		certificateSha256: new X509Certificate(fixture.clientCert).fingerprint256
			.replaceAll(":", "")
			.toLowerCase(),
		rootVersion: "7",
		bindingDigest: "1".repeat(64),
		systemdCredentialObserved: true,
		credentialKeyMatchesCertificate: true,
		freshnessProved: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
	});
}

async function serverFor(fixture, response, options = {}) {
	let observed;
	const server = createServer(
		{
			key: fixture.serverKey,
			cert: fixture.serverCert,
			ca: fixture.ca,
			requestCert: options.requestCert ?? true,
			rejectUnauthorized: options.requestCert ?? true,
		},
		(request, reply) => {
			const chunks = [];
			request.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
			request.on("end", () => {
				observed = { path: request.url, method: request.method };
				if (options.validateRequest !== false) {
					const body = Buffer.concat(chunks).toString("utf8");
					const parsed = captureClosedMediatorPreflightRequest(
						JSON.parse(body),
					);
					const encoded = request.headers["x-posta-signature"];
					observed.validSignature =
						typeof encoded === "string" &&
						verify(
							"sha256",
							closedMediatorPreflightSigningBytes(parsed),
							{
								key: createPublicKey(fixture.clientCert),
								padding: constants.RSA_PKCS1_PSS_PADDING,
								saltLength: 32,
							},
							Buffer.from(encoded ?? "", "base64url"),
						);
				}
				if (response === "lost") request.socket.destroy();
				else if (response === "timeout") return;
				else {
					const status = typeof response === "number" ? response : 503;
					const responseBody =
						response === "bad-body"
							? "{}"
							: response === "oversized"
								? "x".repeat(300)
								: '{"error":"unavailable"}';
					reply.writeHead(status, {
						"content-type":
							response === "bad-header" ? "text/plain" : "application/json",
						...(status === 302 ? { location: "https://other.invalid/" } : {}),
						...(response === "truncated" ? { "content-length": "30" } : {}),
					});
					reply.end(responseBody);
				}
			});
		},
	);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		origin: `https://localhost:${server.address().port}`,
		observed: () => observed,
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}

test("canonical 503 is only an unavailable observation and never readiness", async () => {
	const fixture = certificates();
	const server = await serverFor(fixture, 503);
	try {
		const result = await performClosedMediatorPreflight({
			identity: identity(fixture),
			origin: server.origin,
			certificatePem: fixture.clientCert,
			privateKeyBytes: fixture.clientKey,
			serverCaPem: fixture.ca,
			timeoutMs: 2000,
		});
		assert.equal(result.canonicalUnavailableObserved, true);
		assert.equal(result.ready, false);
		assert.equal(result.httpStatus, 503);
		assert.equal(result.mediatorIdentityProved, false);
		assert.equal(result.mutualTlsProved, false);
		assert.equal(result.challengeProved, false);
		assert.equal(Object.hasOwn(result, "challenge"), false);
		assert.equal(result.admission, false);
		assert.deepEqual(server.observed(), {
			path: closedMediatorPreflightPath,
			method: "POST",
			validSignature: true,
		});
	} finally {
		await server.close();
		rmSync(fixture.directory, { recursive: true, force: true });
	}
});

test("canonical 503 from HTTPS without client-certificate or signature validation proves nothing", async () => {
	const fixture = certificates();
	const server = await serverFor(fixture, 503, {
		requestCert: false,
		validateRequest: false,
	});
	try {
		const result = await performClosedMediatorPreflight({
			identity: identity(fixture),
			origin: server.origin,
			certificatePem: fixture.clientCert,
			privateKeyBytes: fixture.clientKey,
			serverCaPem: fixture.ca,
			timeoutMs: 2000,
		});
		assert.deepEqual(result, {
			canonicalUnavailableObserved: true,
			ready: false,
			httpStatus: 503,
			mediatorIdentityProved: false,
			mutualTlsProved: false,
			challengeProved: false,
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		});
		assert.deepEqual(server.observed(), {
			path: closedMediatorPreflightPath,
			method: "POST",
		});
	} finally {
		await server.close();
		rmSync(fixture.directory, { recursive: true, force: true });
	}
});

for (const response of [200, 403, 302, "lost"]) {
	test(`HTTP ${response} cannot satisfy the closed preflight`, async () => {
		const fixture = certificates();
		const server = await serverFor(fixture, response);
		try {
			await assert.rejects(
				performClosedMediatorPreflight({
					identity: identity(fixture),
					origin: server.origin,
					certificatePem: fixture.clientCert,
					privateKeyBytes: fixture.clientKey,
					serverCaPem: fixture.ca,
					timeoutMs: 2000,
				}),
				/preflight unavailable/,
			);
		} finally {
			await server.close();
			rmSync(fixture.directory, { recursive: true, force: true });
		}
	});
}

for (const response of [
	"bad-body",
	"bad-header",
	"oversized",
	"truncated",
	"timeout",
]) {
	test(`${response} cannot satisfy the closed preflight`, async () => {
		const fixture = certificates();
		const server = await serverFor(fixture, response);
		try {
			await assert.rejects(
				performClosedMediatorPreflight({
					identity: identity(fixture),
					origin: server.origin,
					certificatePem: fixture.clientCert,
					privateKeyBytes: fixture.clientKey,
					serverCaPem: fixture.ca,
					timeoutMs: response === "timeout" ? 50 : 2000,
				}),
				/preflight unavailable/,
			);
		} finally {
			await server.close();
			rmSync(fixture.directory, { recursive: true, force: true });
		}
	});
}

test("a different server CA fails before a CLOSED observation", async () => {
	const fixture = certificates();
	const other = certificates();
	const server = await serverFor(fixture, 503);
	try {
		await assert.rejects(
			performClosedMediatorPreflight({
				identity: identity(fixture),
				origin: server.origin,
				certificatePem: fixture.clientCert,
				privateKeyBytes: fixture.clientKey,
				serverCaPem: other.ca,
				timeoutMs: 2000,
			}),
			/preflight unavailable/,
		);
	} finally {
		await server.close();
		rmSync(fixture.directory, { recursive: true, force: true });
		rmSync(other.directory, { recursive: true, force: true });
	}
});

test("not-yet-valid and expired client certificates fail before transport", async () => {
	const fixture = certificates();
	const certificate = new X509Certificate(fixture.clientCert);
	const originalNow = Date.now;
	try {
		for (const now of [
			Date.parse(certificate.validFrom) - 1,
			Date.parse(certificate.validTo),
		]) {
			Date.now = () => now;
			await assert.rejects(
				performClosedMediatorPreflight({
					identity: identity(fixture),
					origin: "https://localhost:443",
					certificatePem: fixture.clientCert,
					privateKeyBytes: fixture.clientKey,
					serverCaPem: fixture.ca,
					timeoutMs: 100,
				}),
				/preflight unavailable/,
			);
		}
	} finally {
		Date.now = originalNow;
		rmSync(fixture.directory, { recursive: true, force: true });
	}
});

test("CLI is negative-only and does not expose credential material", () => {
	const secret = "fixture-private-secret-never-log";
	const result = spawnSync(
		process.execPath,
		["scripts/posta-mediator-closed-preflight.mjs"],
		{
			encoding: "utf8",
			env: { ...process.env, POSTA_FORBIDDEN_FIXTURE_SECRET: secret },
		},
	);
	assert.notEqual(result.status, 0);
	assert.equal(result.stdout, "");
	assert.equal(
		result.stderr,
		"posta mediator remains closed; supervisor blocked\n",
	);
	assert.doesNotMatch(`${result.stdout}${result.stderr}`, new RegExp(secret));
	const source = readFileSync(
		"scripts/posta-mediator-closed-preflight.mjs",
		"utf8",
	);
	assert.doesNotMatch(
		source,
		/console\.|process\.argv\[|PRIVATE KEY|clientSecret/,
	);
	assert.equal(createHash("sha256").update(source).digest("hex").length, 64);
	const client = readFileSync(
		"server/intake/closed-mediator-preflight.mjs",
		"utf8",
	);
	assert.doesNotMatch(client, /\/admin|\/reserve|\/confirm|v1\/authority/);
});

test("systemd keeps the negative preflight outside the slice and before supervisor", () => {
	const unit = readFileSync(
		"infra/aws/candidates/paired/posta-mediator-preflight.service",
		"utf8",
	);
	const supervisor = readFileSync(
		"infra/aws/candidates/paired/posta-coordinator-supervisor.service",
		"utf8",
	);
	for (const required of [
		"Type=oneshot",
		"User=posta-preflight",
		"UnsetEnvironment=AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_PROFILE AWS_DEFAULT_PROFILE AWS_CONTAINER_CREDENTIALS_RELATIVE_URI AWS_CONTAINER_CREDENTIALS_FULL_URI AWS_WEB_IDENTITY_TOKEN_FILE AWS_ROLE_ARN",
		"ExecStart=/opt/posta/current/bin/node /opt/posta/current/scripts/posta-mediator-closed-preflight.mjs",
		"PrivateNetwork=no",
		"RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6",
		"IPAddressDeny=169.254.169.254/32",
		"IPAddressDeny=fd00:ec2::254/128",
	])
		assert.match(unit, new RegExp(required.replaceAll("/", "\\/")));
	assert.doesNotMatch(unit, /^Slice=/m);
	assert.doesNotMatch(unit, /\[Install\]|DynamoDB|SES_|SQS_|IMDS|\/admin/);
	assert.match(
		supervisor,
		/^Requires=system-posta\.slice posta-mediator-preflight\.service$/m,
	);
	assert.match(
		supervisor,
		/^After=system-posta\.slice posta-mediator-preflight\.service$/m,
	);
	const fixture = readFileSync(
		"tests/linux/run-closed-mediator-preflight-fixture.sh",
		"utf8",
	);
	assert.match(fixture, /ExecStart=\/bin\/false/);
	assert.match(
		fixture,
		/MainPID --value posta-coordinator-supervisor\.service/,
	);
	assert.match(fixture, /\$slice_path\/cgroup\.procs/);
	assert.match(fixture, /posta-worker\.service/);
});
