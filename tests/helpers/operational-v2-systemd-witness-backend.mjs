// Disposable HTTPS witness backend for the Linux systemd composition fixture.
// It reuses the signed authority fixture; it never creates production authority,
// AWS clients, or coordinator capabilities.
import {
	createHash,
} from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "node:https";
import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	lstatSync,
	rmSync,
	writeFileSync,
	mkdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { artifactNames, createOperationalV2CoordinatorArtifactMaterial } from "./operational-v2-coordinator-artifact-material.mjs";

const unavailable = () => new Error("operational v2 systemd witness backend unavailable");
const hash = (value) => createHash("sha256").update(value).digest("hex");
function canonicalValue(value) {
	if (Array.isArray(value)) return value.map(canonicalValue);
	if (value && typeof value === "object")
		return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
	return value;
}
const canonical = (value) => Buffer.from(`${JSON.stringify(canonicalValue(value))}\n`);
const allowedBindAddresses = new Set(["93.184.216.34", "93.184.216.35"]);
const hostPattern = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function requireFixtureContext() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		typeof process.env.AWS_LAMBDA_FUNCTION_NAME !== "string" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME.length === 0 ||
		process.env.POSTA_FIXTURE_NETWORK_NONE !== "1"
	)
		throw unavailable();
}

function requireOptions(value) {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw unavailable();
	const { authority, directory, identity, main, dlq } = value;
	if (
		!authority || typeof authority !== "object" || Array.isArray(authority) ||
		typeof directory !== "string" ||
		!directory.startsWith("/tmp/posta-v2-witness-") ||
		!identity ||
		!main ||
		!dlq ||
		!Number.isSafeInteger(main.port) ||
		!Number.isSafeInteger(dlq.port) ||
		main.port < 1 || main.port > 65535 ||
		dlq.port < 1 || dlq.port > 65535 ||
		!allowedBindAddresses.has(main.bindAddress) ||
		!allowedBindAddresses.has(dlq.bindAddress) ||
		main.bindAddress === dlq.bindAddress ||
		!hostPattern.test(main.hostname) ||
		!hostPattern.test(dlq.hostname) ||
		main.hostname === dlq.hostname
	)
		throw unavailable();
	for (const name of ["coordinatorUid", "coordinatorGid", "observerUid", "observerGid", "mainDialerUid", "mainDialerGid", "dlqDialerUid", "dlqDialerGid"]) {
		if (!Number.isSafeInteger(identity[name]) || identity[name] <= 1) throw unavailable();
	}
	if (identity.coordinatorUid === identity.observerUid) throw unavailable();
	return { authority, directory, identity, main, dlq };
}

function writePrivate(path, bytes) {
	writeFileSync(path, bytes, { mode: 0o400, flag: "wx" });
}

function privateDirectory(path) {
	if (typeof path !== "string" || !path.startsWith("/tmp/posta-v2-witness-")) throw unavailable();
	return path;
}

function certificateFor(directory, hostname) {
	const temporary = mkdtempSync(join(directory, ".tls-"));
	const keyPath = join(temporary, "key.pem");
	const certPath = join(temporary, "cert.pem");
	try {
		execFileSync("openssl", [
			"req", "-x509", "-newkey", "rsa:2048", "-nodes",
			"-keyout", keyPath, "-out", certPath, "-days", "1",
			"-subj", `/CN=${hostname}`,
			"-addext", `subjectAltName=DNS:${hostname}`,
		], { stdio: "ignore" });
		return {
			key: readFileSync(keyPath),
			cert: readFileSync(certPath),
		};
	} finally {
		rmSync(temporary, { recursive: true, force: true });
	}
}

function readBody(request) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		request.on("data", (chunk) => {
			size += chunk.length;
			if (size > 32_768) {
				request.destroy();
				reject(unavailable());
				return;
			}
			chunks.push(chunk);
		});
		request.once("end", () => resolve(Buffer.concat(chunks)));
		request.once("error", reject);
	});
}

async function serveRequest(request, response, kind, endpoint, authority) {
	try {
		const expectedId = authority.environment[`${kind}ServiceTokenClientId`];
		const expectedSecret = authority.environment[`${kind}ServiceTokenClientSecret`];
		if (
			request.method !== "POST" ||
			request.url !== "/v2/witness/observe" ||
			request.headers.accept !== "application/json" ||
			request.headers["content-type"] !== "application/json" ||
			request.headers["cf-access-client-id"] !== expectedId ||
			request.headers["cf-access-client-secret"] !== expectedSecret
		)
			throw unavailable();
		const body = await readBody(request);
		JSON.parse(body.toString("utf8"));
		const upstream = await authority.observerFetch(endpoint, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"cf-access-client-id": expectedId,
				"cf-access-client-secret": expectedSecret,
			},
			body: body.toString("utf8"),
		});
		const bytes = Buffer.from(await upstream.arrayBuffer());
		response.writeHead(upstream.status, {
			"content-type": "application/json",
			"content-length": String(bytes.length),
			"cache-control": "no-store",
		});
		response.end(bytes);
	} catch {
		if (!response.headersSent) response.writeHead(503, { "content-length": "0" });
		response.end();
	}
}

async function startServer(server, bindAddress, port) {
	server.listen(port, bindAddress);
	await once(server, "listening");
}

export async function createOperationalV2SystemdWitnessBackend(options) {
	requireFixtureContext();
	const input = requireOptions(options);
	mkdirSync(input.directory, { recursive: true, mode: 0o700 });
	const authority = input.authority;
	const endpoints = {};
	const tls = {};
	for (const kind of ["main", "dlq"]) {
		const configured = new URL(authority.environment[`${kind}WitnessEndpoint`]);
		if (configured.pathname !== "/v2/witness/observe") throw unavailable();
		const requested = input[kind];
		if (requested.hostname !== configured.hostname) throw unavailable();
		const certificate = certificateFor(input.directory, configured.hostname);
		tls[kind] = certificate;
		endpoints[kind] = Object.freeze({
			hostname: configured.hostname,
			port: requested.port,
			bindAddress: requested.bindAddress,
			url: `https://${configured.hostname}:${requested.port}/v2/witness/observe`,
		});
	}
	const coordinatorMaterial = createOperationalV2CoordinatorArtifactMaterial(authority);
	const artifacts = {
		...authority.artifacts,
		mainPlanBytes: Buffer.from(coordinatorMaterial.artifacts.mainPlan),
		dlqPlanBytes: Buffer.from(coordinatorMaterial.artifacts.dlqPlan),
	};
	const coordinatorFiles = {};
	for (const [key, suffix] of Object.entries(artifactNames)) {
		const bytes = Buffer.from(coordinatorMaterial.artifacts[key]);
		coordinatorMaterial.anchor[`${key}Sha256`] = hash(bytes);
		coordinatorFiles[`posta-authority-v2-${suffix}`] = bytes;
	}
	const coordinatorAnchor = Buffer.from(`${JSON.stringify(coordinatorMaterial.anchor)}\n`);
	coordinatorFiles["posta-authority-v2-anchor.json"] = coordinatorAnchor;
	coordinatorFiles["posta-authority-v2-anchor.sha256"] = Buffer.from(`${hash(coordinatorAnchor)}\n`);
	const files = {};
	const unixConfig = {
		protocol: "POSTA_WITNESS_OBSERVE_UNIX_V1",
		installationId: authority.identity.installationId,
		generationId: authority.identity.generationId,
		epochId: authority.identity.epochId,
		coordinatorUid: input.identity.coordinatorUid,
		coordinatorGid: input.identity.coordinatorGid,
		observerUid: input.identity.observerUid,
		observerGid: input.identity.observerGid,
		socketPath: "/run/posta-witness-observe/control.sock",
	};
	const unixBytes = canonical(unixConfig);
	files.unixConfig = unixBytes;
	files.unixHash = Buffer.from(`${hash(unixBytes)}\n`);
	const backend = {
		version: 1,
		protocol: "POSTA_WITNESS_OBSERVE_BACKEND_V1",
		installationId: authority.identity.installationId,
		generationId: authority.identity.generationId,
		epochId: authority.identity.epochId,
	};
	for (const kind of ["main", "dlq"]) {
		const prefix = kind === "main" ? "main" : "dlq";
		const planBytes = Buffer.from(kind === "main" ? artifacts.mainPlanBytes : artifacts.dlqPlanBytes);
		const pinsBytes = Buffer.from(kind === "main" ? artifacts.mainWitnessPinsBytes : artifacts.dlqWitnessPinsBytes);
		const caPem = Buffer.from(tls[kind].cert);
		const clientId = Buffer.from(authority.environment[`${kind}ServiceTokenClientId`]);
		const clientSecret = Buffer.from(authority.environment[`${kind}ServiceTokenClientSecret`]);
		const plan = JSON.parse(planBytes.toString("utf8"));
		const pending = plan.pending;
		files[`${prefix}Plan`] = planBytes;
		files[`${prefix}Pins`] = pinsBytes;
		files[`${prefix}Ca`] = caPem;
		files[`${prefix}ClientId`] = clientId;
		files[`${prefix}ClientSecret`] = clientSecret;
		backend[kind] = {
			hostname: endpoints[kind].hostname,
			dialerUid: input.identity[`${kind}DialerUid`],
			dialerGid: input.identity[`${kind}DialerGid`],
			operationId: plan.operationId,
			rootVersion: pending.rootVersion,
			bindingDigest: pending.bindingDigest,
			planSha256: hash(planBytes),
			pinsSha256: hash(pinsBytes),
			caSha256: hash(caPem),
			clientIdSha256: hash(clientId),
			clientSecretSha256: hash(clientSecret),
		};
	}
	const backendBytes = canonical(backend);
	files.backend = backendBytes;
	const writeObserverCredentials = (directory = input.directory) => {
		privateDirectory(directory);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		writePrivate(join(directory, "posta-witness-observe-unix-config"), files.unixConfig);
		writePrivate(join(directory, "posta-witness-observe-unix-sha256"), files.unixHash);
		writePrivate(join(directory, "posta-witness-observe-backend.json"), files.backend);
		for (const kind of ["main", "dlq"]) {
			const prefix = kind === "main" ? "main" : "dlq";
			for (const [key, suffix] of [["Plan", "plan.json"], ["Pins", "pins.json"], ["Ca", "ca.pem"], ["ClientId", "client-id"], ["ClientSecret", "client-secret"]])
				writePrivate(join(directory, `posta-witness-${prefix}-${suffix}`), files[`${prefix}${key}`]);
		}
	};
	const writeCoordinatorArtifacts = (directory = input.directory) => {
		privateDirectory(directory);
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		for (const [name, bytes] of Object.entries(coordinatorFiles)) writePrivate(join(directory, name), bytes);
	};
	const expectedCredentialBytes = Object.freeze({
		"posta-witness-observe-unix-config": files.unixConfig,
		"posta-witness-observe-unix-sha256": files.unixHash,
		"posta-witness-observe-backend.json": files.backend,
		...Object.fromEntries(Object.entries(files).filter(([name]) => name.endsWith("Plan") || name.endsWith("Pins") || name.endsWith("Ca") || name.endsWith("ClientId") || name.endsWith("ClientSecret")).map(([name, bytes]) => [
			`posta-witness-${name.startsWith("main") ? "main" : "dlq"}-${name.slice(name.startsWith("main") ? 4 : 3).replace("Plan", "plan.json").replace("Pins", "pins.json").replace("Ca", "ca.pem").replace("ClientId", "client-id").replace("ClientSecret", "client-secret")}`,
			bytes,
		])),
		...coordinatorFiles,
	});
	const credentialNames = Object.freeze(Object.keys(expectedCredentialBytes));
	const preflightCredentials = (directory = input.directory) => {
		privateDirectory(directory);
		const expected = new Set(credentialNames);
		const actual = new Set(readdirSync(directory));
		if (actual.size !== expected.size || [...actual].some((name) => !expected.has(name))) throw unavailable();
		for (const name of expected) {
			const path = join(directory, name);
			const info = lstatSync(path);
			if (!info.isFile() || info.nlink !== 1 || (info.mode & 0o7777) !== 0o400) throw unavailable();
			const bytes = readFileSync(path);
			const expectedBytes = expectedCredentialBytes[name];
			if (!expectedBytes || !bytes.equals(expectedBytes)) throw unavailable();
		}
		return Object.freeze({ ready: true, count: expected.size, materialDigest: hash(Buffer.from(JSON.stringify([...expected].sort().map((name) => [name, hash(expectedCredentialBytes[name])])))) });
	};
	writeObserverCredentials();
	writeCoordinatorArtifacts();
	preflightCredentials();
	const servers = {};
	for (const kind of ["main", "dlq"]) {
		const endpoint = `https://${endpoints[kind].hostname}/v2/witness/observe`;
		servers[kind] = createServer(tls[kind], (request, response) => {
			void serveRequest(request, response, kind, endpoint, authority);
		});
	}
	let started = false;
	return Object.freeze({
		authority,
		artifacts: Object.freeze({ ...authority.artifacts }),
		observer: Object.freeze({ unixConfigBytes: unixBytes, backendConfigBytes: backendBytes, files: Object.freeze({ ...files }) }),
		coordinator: Object.freeze({ anchor: coordinatorMaterial.anchor, files: Object.freeze({ ...coordinatorFiles }) }),
		endpoints: Object.freeze(endpoints),
		writeObserverCredentials,
		writeCoordinatorArtifacts,
		preflightCredentials,
		async start() {
			if (started) throw unavailable();
			await startServer(servers.main, endpoints.main.bindAddress, endpoints.main.port);
			try {
				await startServer(servers.dlq, endpoints.dlq.bindAddress, endpoints.dlq.port);
			} catch (error) {
				servers.main.close();
				throw error;
			}
			started = true;
			return Object.freeze({ main: true, dlq: true });
		},
		async close() {
			await Promise.all(Object.values(servers).map(async (server) => {
				if (server.listening) {
					server.close();
					await once(server, "close");
				}
			}));
			started = false;
			return Object.freeze({ closed: true });
		},
	});
}

function cliOptions(argv) {
	const values = {};
	for (let index = 0; index < argv.length; index += 2) {
		const key = argv[index];
		const value = argv[index + 1];
		if (!key?.startsWith("--") || value === undefined || values[key] !== undefined) throw unavailable();
		values[key] = value;
	}
	const number = (key) => {
		if (!/^[0-9]+$/.test(values[key] ?? "")) throw unavailable();
		return Number(values[key]);
	};
	const identity = Object.fromEntries([
		["coordinatorUid", "--coordinator-uid"], ["coordinatorGid", "--coordinator-gid"],
		["observerUid", "--observer-uid"], ["observerGid", "--observer-gid"],
		["mainDialerUid", "--main-dialer-uid"], ["mainDialerGid", "--main-dialer-gid"],
		["dlqDialerUid", "--dlq-dialer-uid"], ["dlqDialerGid", "--dlq-dialer-gid"],
	].map(([name, key]) => [name, number(key)]));
	return {
		directory: values["--directory"],
		nodeRuntimeSha256: values["--node-runtime-sha256"],
		transportSha256: values["--transport-sha256"],
		identity,
		main: { hostname: values["--main-host"], port: number("--main-port"), bindAddress: values["--main-bind"] },
		dlq: { hostname: values["--dlq-host"], port: number("--dlq-port"), bindAddress: values["--dlq-bind"] },
	};
}

const invokedPath = process.argv[1] && !process.argv[1].startsWith("-")
	? pathToFileURL(resolve(process.argv[1])).href
	: null;
if (invokedPath && import.meta.url === invokedPath) {
	try {
		const backend = await createOperationalV2SystemdWitnessBackend(cliOptions(process.argv.slice(2)));
		await backend.start();
		process.stdout.write(JSON.stringify({ protocol: "POSTA_V2_SYSTEMD_WITNESS_BACKEND_FIXTURE_V1", ready: true, credentialCount: backend.preflightCredentials().count, main: true, dlq: true }) + "\n");
		const shutdown = async () => { await backend.close(); process.exit(0); };
		process.once("SIGTERM", shutdown);
		process.once("SIGINT", shutdown);
	} catch {
		process.exitCode = 1;
	}
}
