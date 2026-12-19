// 0.2.1 lote S2. Policy 11 sender child for tests/owner-ses-v11-sender.test.mjs.
// Every IP-capable entry point is armed to throw BEFORE the sender modules
// are imported. The handoff descriptors are real nonblocking AF_UNIX
// SOCK_SEQPACKET ends created by the Python launcher.
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	writeFileSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";

const hits = [];
function guard(name) {
	return () => {
		hits.push(name);
		throw new Error("network guard: " + name);
	};
}
net.connect = guard("net.connect");
net.createConnection = guard("net.createConnection");
net.Socket.prototype.connect = guard("net.Socket.connect");
tls.connect = guard("tls.connect");
dgram.createSocket = guard("dgram.createSocket");
http.request = guard("http.request");
http.get = guard("http.get");
https.request = guard("https.request");
https.get = guard("https.get");
globalThis.fetch = guard("fetch");
globalThis.WebSocket = guard("WebSocket");

const [scenario, ...fds] = process.argv.slice(2);
const handoffFds = fds.map(Number);
const region = "us-east-2",
	accountId = "123456789012";
const ownerEmail = "owner@example.invalid",
	sender = "sender@example.invalid";
const iam = "arn:aws:iam::" + accountId + ":role/";
const topicArn = "arn:aws:sns:" + region + ":" + accountId + ":Fixture";
const config = {
	protocol: "POSTA_OWNER_SES_CONFIG_V1",
	senderRoleArn: iam + "OwnerSender",
	diagnostics: {
		protocol: "POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2",
		installationId: "fixture",
		generationId: "generation",
		epochId: "epoch",
		tenantId: "tenant",
		sender,
		region,
		accountId,
		roleArn: iam + "DiagnosticsReadOnly",
		identity: "example.invalid",
		configurationSet: "owner-test",
		topicArn,
		subscriptionArn: topicArn + ":00000000-0000-4000-8000-000000000000",
		appUrl: "https://posta.example.invalid",
		ownerEmail,
		sendEnabled: false,
		testEnabled: true,
		providerMode: "ses",
	},
};
const credentials = {
	accessKeyId: "ASIA" + "A".repeat(16),
	secretAccessKey: "A".repeat(40),
	sessionToken: "syntheticOnly",
	expiration: new Date(Date.now() + 120000).toISOString(),
};
const jobId = "11111111-1111-4111-8111-111111111111";
const attemptId = "22222222-2222-4222-8222-222222222222";
const job = {
	id: jobId,
	tenant: "tenant",
	campaign: "campaign",
	contact: "contact",
	email: ownerEmail,
	mode: "ses-test",
	status: "processing",
	token: "1".repeat(64),
	html: "<p>Teste local</p>",
	subject: "[TESTE INTERNO] Local",
	created: new Date().toISOString(),
	sender: JSON.stringify({ name: "Empresa", address: sender }),
	reply_to: sender,
};
const permit = Object.freeze({
	installationId: "fixture",
	generationId: "generation",
	epochId: "epoch",
	attemptId,
	jobId,
});

function inetSockets() {
	const inodes = new Set();
	for (const name of ["tcp", "tcp6", "udp", "udp6", "raw", "raw6"]) {
		let text = "";
		try {
			text = readFileSync("/proc/net/" + name, "ascii");
		} catch {
			continue;
		}
		for (const line of text.split("\n").slice(1)) {
			const inode = line.trim().split(/\s+/)[9];
			if (inode && inode !== "0") inodes.add(inode);
		}
	}
	let count = 0;
	for (const fd of readdirSync("/proc/self/fd")) {
		let target = "";
		try {
			target = readlinkSync("/proc/self/fd/" + fd);
		} catch {
			continue;
		}
		const match = /^socket:\[(\d+)\]$/.exec(target);
		if (match && inodes.has(match[1])) count++;
	}
	return count;
}

function errorText(error) {
	return error instanceof Error ? error.message : String(error);
}

function production() {
	// The production port must not depend on the lab gate: flip it off.
	process.env.NODE_ENV = "production";
	delete process.env.POSTA_TEST_SLICE;
}

// An injected namespace view for the self-check: the real header and routes,
// `lo`, and one `extra` interface. Every other scenario uses the real
// /proc/self/net and /sys/class/net of the --network none container.
function procNetView(extra) {
	const dir = mkdtempSync(join(tmpdir(), "posta-v11-net-"));
	const dev = readFileSync("/proc/self/net/dev", "ascii").split("\n");
	const lo = dev.find((line) => line.trim().startsWith("lo:"));
	const lines = [
		dev[0],
		dev[1],
		lo,
		...(extra ? [lo.replace("lo:", extra + ":")] : []),
		"",
	];
	writeFileSync(join(dir, "dev"), lines.join("\n"));
	writeFileSync(
		join(dir, "route"),
		readFileSync("/proc/self/net/route", "ascii"),
	);
	writeFileSync(
		join(dir, "ipv6_route"),
		readFileSync("/proc/self/net/ipv6_route", "ascii"),
	);
	return dir;
}

async function runtimeScenario({
	refuse = false,
	extra,
	expired = false,
} = {}) {
	const { createOwnerSesChannelFixture } = await import(
		"../../server/intake/operational-owner-ses-channel.mjs"
	);
	const abort = new AbortController(),
		frames = [];
	// The FD34 channel fixture is a test transport for the coordinator side.
	const channel = createOwnerSesChannelFixture({
		role: "owner-ses",
		config,
		async read() {
			if (refuse) return { ...frames[0], refused: true };
			const request = {
				...frames[0],
				requestId: "3".repeat(64),
				attemptId,
				job,
			};
			const order = [...Object.keys(request), ...Object.keys(job)].sort();
			const requestHash = createHash("sha256")
				.update(JSON.stringify(request, order))
				.digest("hex");
			return { ...request, requestHash };
		},
		async write(frame) {
			frames.push(frame);
			if ("providerId" in frame || refuse) setImmediate(() => abort.abort());
		},
		close() {},
	});
	production();
	const { createOwnerSesWriterHandoff } = await import(
		"../../server/intake/operational-owner-ses-writer-handoff.mjs"
	);
	const { assertOwnerSesServiceHandoff } = await import(
		"../../server/intake/operational-owner-ses-channel.mjs"
	);
	const { runOwnerSesRuntimeV11 } = await import(
		"../../scripts/owner-ses-runtime-v11.mjs"
	);
	const port = createOwnerSesWriterHandoff({
		handoffFd: handoffFds[0],
		assertFence: () => assertOwnerSesServiceHandoff(channel, config),
	});
	let material = { config, credentials };
	if (expired) {
		// Valid at capture and at the job's own check. The clock then jumps 20 s
		// when the request is dated, so only authorize() sees an expiry.
		material = {
			config,
			credentials: {
				...credentials,
				expiration: new Date(Date.now() + 25000).toISOString(),
			},
		};
		const RealDate = Date,
			realNow = Date.now;
		let offset = 0;
		globalThis.Date = class extends RealDate {
			constructor(...args) {
				if (args.length) super(...args);
				else {
					offset += 20000;
					super(realNow() + offset);
				}
			}
			static now() {
				return realNow() + offset;
			}
		};
	}
	let error;
	try {
		await runOwnerSesRuntimeV11(
			channel,
			material,
			port,
			abort.signal,
			extra ? procNetView(extra) : undefined,
		);
	} catch (caught) {
		error = errorText(caught);
	}
	return {
		error,
		coordinatorFrames: frames.length,
		providerId: frames.at(-1)?.providerId,
		refusedFrame: frames.at(-1)?.refused === true,
	};
}

async function handlerScenario() {
	production();
	const handoff = await import(
		"../../server/intake/operational-owner-ses-writer-handoff.mjs"
	);
	const { buildOwnerSesSendEmailRequest } = await import(
		"../../server/intake/owner-ses-signed-request.mjs"
	);
	const request = () =>
		buildOwnerSesSendEmailRequest({
			region,
			credentials,
			owner: ownerEmail,
			sender,
			configurationSet: "owner-test",
			appUrl: "https://posta.example.invalid",
			job,
			attemptId,
			now: new Date(),
		});
	const results = [];
	async function attempt(label, fn) {
		try {
			await fn();
			results.push([label, "returned"]);
		} catch (error) {
			results.push([label, errorText(error)]);
		}
	}
	const port = (fd, fence = () => true) =>
		handoff.createOwnerSesWriterHandoff({ handoffFd: fd, assertFence: fence });
	if (scenario === "double") {
		const first = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0]),
			() => permit,
		);
		const second = port(handoffFds[1]);
		await attempt("first", () => first.handOff(request()));
		results.push(["outcome", first.outcome().phase]);
		await attempt("again", () => first.handOff(request()));
		// After an uncertain handoff the process never builds another writer.
		await attempt("successor", () =>
			handoff
				.createOwnerSesWriterFirstWrite(second, () => permit)
				.handOff(request()),
		);
	} else if (scenario === "unauthorized") {
		const writer = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0]),
			() => {
				throw new Error("no permit");
			},
		);
		await attempt("first", () => writer.handOff(request()));
		results.push(["outcome", writer.outcome().phase]);
		await attempt("again", () => writer.handOff(request()));
	} else if (scenario === "fence") {
		const writer = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0], () => false),
			() => permit,
		);
		await attempt("first", () => writer.handOff(request()));
		results.push(["outcome", writer.outcome().phase]);
	} else if (scenario === "aborted") {
		const writer = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0]),
			() => permit,
		);
		await attempt("first", () =>
			writer.handOff(request(), { abortSignal: AbortSignal.abort() }),
		);
		results.push(["outcome", writer.outcome().phase]);
	} else if (scenario === "malformed") {
		const writer = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0]),
			() => permit,
		);
		const bytes = request();
		await attempt("first", () =>
			writer.handOff(Buffer.concat([bytes, Buffer.alloc(16384)])),
		);
		results.push(["outcome", writer.outcome().phase]);
	} else if (scenario === "reenter") {
		// Propagating re-entry: the outer call refuses, nothing is written.
		const blocked = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0]),
			() => blocked.handOff(request()),
		);
		await attempt("propagate", () => blocked.handOff(request()));
		results.push(["outcome", blocked.outcome().phase]);
		// Swallowed re-entry: the inner call is refused, the outer writes once.
		const inner = [];
		const swallow = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[1]),
			() => {
				try {
					swallow.handOff(request());
				} catch (error) {
					inner.push(errorText(error));
				}
				return permit;
			},
		);
		await attempt("swallow", () => swallow.handOff(request()));
		results.push(
			["inner", inner.join(",")],
			["outcome", swallow.outcome().phase],
		);
	} else if (scenario === "eagain" || scenario === "peer-closed") {
		const writer = handoff.createOwnerSesWriterFirstWrite(
			port(handoffFds[0]),
			() => permit,
		);
		await attempt("first", () => writer.handOff(request()));
		results.push(["outcome", writer.outcome().phase]);
		await attempt("again", () => writer.handOff(request()));
	} else throw new Error("unknown scenario");
	return { results };
}

const runtimes = {
	runtime: {},
	"refused-job": { refuse: true },
	netdev: { extra: "eth0" },
	expired: { expired: true },
};
const output = Object.hasOwn(runtimes, scenario)
	? await runtimeScenario(runtimes[scenario])
	: await handlerScenario();
let guardArmed = false;
try {
	net.connect(443, "192.0.2.1");
} catch {
	guardArmed = true;
}
process.stdout.write(
	JSON.stringify({
		...output,
		guardHits: hits.length - 1,
		guardArmed,
		inetSockets: inetSockets(),
	}) + "\n",
);
