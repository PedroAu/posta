// 0.2.1 lote S2. Policy 11 Node sender: it holds the SES credential, builds
// and signs the request, and hands one frame to the separate TLS writer. It
// has no network module on its import graph and opens no IP socket.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { SESv2Client } from "@aws-sdk/client-sesv2";
import { SignatureV4 } from "@smithy/signature-v4";
import { captureAttemptDelivery } from "../server/attempt-delivery-binding.mjs";
import { createDeliveryCore } from "../server/delivery-core.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const entry = resolve(root, "scripts/posta-operational-owner-ses-v11.mjs");
const legacyEntry = resolve(root, "scripts/posta-operational-owner-ses.mjs");
const helper = resolve(root, "tests/helpers/owner-ses-v11-child.mjs");
const writer = resolve(root, "scripts/posta_owner_ses_tls_writer.py");
const region = "us-east-2",
	host = "email." + region + ".amazonaws.com";
const linux = { skip: process.platform !== "linux" };

// ---------------------------------------------------------------------------
// Static import-graph guard.

const network = new Set([
	"net",
	"tls",
	"http",
	"https",
	"http2",
	"dgram",
	"dns",
	"undici",
	"inspector",
	"worker_threads",
	"child_process",
	"cluster",
	"quic",
	"node:sqlite",
]);
// The whole policy 11 sender graph may use only these builtins.
const allowedBuiltins = new Set(["node:crypto", "node:fs", "node:util"]);
// Scanned on the raw source, comments included: a comment trick such as
// '/*' inside a string can never hide code from the guard.
const forbiddenTokens = [
	/\bfetch\b/,
	/\bWebSocket\b/,
	/\bEventSource\b/,
	/\bimport\s*\(/,
	/\brequire\b/,
	/\bgetBuiltinModule\b/,
	/\beval\b/,
	/\bFunction\s*\(/,
	/\bnew\s+Function\b/,
	/\bprocess\s*\[/,
	/\bprocess\s*\.\s*(?:binding|_linkedBinding|dlopen)\b/,
	/\bglobalThis\s*\[/,
	/\bcreateRequire\b/,
	/\bmodule\s*\.\s*register/,
	/\bregisterHooks\b/,
	/\bWorker\b/,
	/\bconstructor\s*\.\s*constructor\b/,
	/\[\s*['"`]constructor['"`]\s*\]/,
];

function importsOf(source) {
	const found = [];
	// Static import/export, with or without whitespace (`import{x}from'node:net'`).
	const pattern =
		/\b(?:import|export)\b\s*(?:[^'"`;()]*?\bfrom\s*)?['"`]([^'"`]+)['"`]/g;
	for (const match of source.matchAll(pattern)) found.push(match[1]);
	return found;
}

function tokensOf(source) {
	return forbiddenTokens.filter((token) => token.test(source)).map(String);
}

function builtinName(specifier) {
	if (specifier.startsWith("node:")) return specifier;
	return builtinModules.includes(specifier) ? "node:" + specifier : undefined;
}

// A single source is clean when it imports only allowed builtins or relative
// modules and holds no forbidden token.
function sourceViolations(source) {
	const imports = importsOf(source).filter(
		(specifier) =>
			!specifier.startsWith(".") &&
			!allowedBuiltins.has(builtinName(specifier)),
	);
	return [...imports, ...tokensOf(source)];
}

function importGraph(start) {
	const files = new Map(),
		builtins = new Set(),
		packages = new Set(),
		tokens = [];
	const pending = [start];
	while (pending.length) {
		const file = pending.pop();
		if (files.has(file)) continue;
		const source = readFileSync(file, "utf8");
		files.set(file, source);
		for (const token of tokensOf(source)) tokens.push([file, token]);
		for (const specifier of importsOf(source)) {
			if (specifier.startsWith("."))
				pending.push(resolve(dirname(file), specifier));
			else if (builtinName(specifier)) builtins.add(builtinName(specifier));
			else packages.add(specifier);
		}
	}
	return {
		files: [...files.keys()],
		builtins: [...builtins].sort(),
		packages: [...packages].sort(),
		tokens,
	};
}

function reachesNetwork(graph) {
	return (
		graph.packages.length > 0 ||
		graph.tokens.length > 0 ||
		graph.builtins.some(
			(name) =>
				network.has(name.slice(5).split("/")[0]) || !allowedBuiltins.has(name),
		)
	);
}

test("static guard: no network module is reachable from the policy 11 sender entry", () => {
	const graph = importGraph(entry);
	assert.deepEqual(
		graph.packages,
		[],
		"no package (SDK, undici, ...) on the graph",
	);
	assert.deepEqual(
		graph.tokens,
		[],
		"no fetch, dynamic import, require or native binding",
	);
	for (const name of graph.builtins)
		assert.ok(allowedBuiltins.has(name), name + " is not allowed");
	assert.equal(reachesNetwork(graph), false);
	for (const file of [
		"scripts/owner-ses-runtime-v11.mjs",
		"server/intake/operational-owner-ses-writer-handoff.mjs",
		"server/intake/owner-ses-signed-request.mjs",
		"server/intake/operational-owner-ses-channel.mjs",
	]) {
		assert.ok(
			graph.files.includes(resolve(root, file)),
			file + " is on the walked graph",
		);
	}
	for (const file of [
		"scripts/owner-ses-runtime.mjs",
		"server/delivery-core.mjs",
		"server/intake/operational-owner-ses-first-write.mjs",
	]) {
		assert.ok(
			!graph.files.includes(resolve(root, file)),
			file + " must stay off the policy 11 graph",
		);
	}
});

test("static guard control: evasive network access forms are all flagged", () => {
	const evasions = [
		"import{connect}from'node:net'",
		'import*as n from"node:tls"',
		"export*from'node:http'",
		"import'node:dgram'",
		"import { request } from 'https'",
		"import x from 'undici'",
		"const net = process.getBuiltinModule('node:net')",
		"eval('import(\"node:net\")')",
		"new Function('return 1')()",
		"Function('return this')()",
		"process['binding']('tcp_wrap')",
		'process["dlopen"](m, p)',
		'process.binding("tcp_wrap")',
		"process[`_linkedBinding`]('x')",
		"createRequire(import.meta.url)('net')",
		"new Worker('data:,')",
		"await import('node:net')",
		"await import ( 'node:' + 'net' )",
		"globalThis['fet' + 'ch']('x')",
		"fetch('https://example.invalid')",
		"({}).constructor.constructor('return process')()",
		"[]['constructor']['constructor']('x')",
		"const r = require('net')",
	];
	for (const source of evasions)
		assert.notDeepEqual(sourceViolations(source), [], source);
	for (const source of [
		"import { readFileSync } from 'node:fs'",
		"import{createHash}from'node:crypto'",
		"export { a } from './local.mjs'",
		"const value = performance.now()",
	]) {
		assert.deepEqual(sourceViolations(source), [], source);
	}
});

test("static guard control: the legacy SDK sender entry is flagged", () => {
	const graph = importGraph(legacyEntry);
	assert.ok(graph.packages.includes("@aws-sdk/client-sesv2"));
	assert.equal(reachesNetwork(graph), true);
	// The SDK itself reaches node:https/node:http2 through its default request handler.
	const require = createRequire(pathToFileURL(legacyEntry));
	const handler = readFileSync(
		require.resolve("@smithy/node-http-handler"),
		"utf8",
	);
	assert.match(handler, /require\("node:https?2?"\)|from "node:https?2?"/);
});

test("runtime guard: loading the policy 11 entry resolves no network builtin", () => {
	const probe = [
		"import { registerHooks } from 'node:module';",
		"const seen = [];",
		"registerHooks({ resolve(specifier, context, next) { const result = next(specifier, context); seen.push(result.url); return result; } });",
		"try { await import(process.argv[1]); } catch {}",
		"process.stdout.write('\\n' + JSON.stringify(seen) + '\\n');",
	].join("\n");
	const run = spawnSync(
		process.execPath,
		["--input-type=module", "-e", probe, pathToFileURL(entry).href],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 20000,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		},
	);
	assert.ifError(run.error);
	assert.equal(
		run.stderr,
		'{"ownerSes":"unavailable"}\n',
		"the entry refuses outside its unit",
	);
	const seen = JSON.parse(run.stdout.trim().split("\n").at(-1));
	assert.ok(seen.length >= 8, "the probe observed the graph");
	const builtins = seen.filter((url) => url.startsWith("node:"));
	assert.deepEqual(
		[...new Set(builtins)].filter((url) => !allowedBuiltins.has(url)),
		[],
	);
	assert.ok(
		seen.every(
			(url) =>
				url.startsWith("node:") || url.startsWith(pathToFileURL(root).href),
		),
	);
	assert.ok(!seen.some((url) => url.includes("/node_modules/")));
});

// ---------------------------------------------------------------------------
// Signed request: equal to the SDK body and the SDK SigV4 signer.

const credentials = Object.freeze({
	accessKeyId: "ASIA" + "B".repeat(16),
	secretAccessKey: "C".repeat(40),
	sessionToken: "syntheticSessionToken==",
});
const attemptId = "22222222-2222-4222-8222-222222222222";
const job = Object.freeze({
	id: "11111111-1111-4111-8111-111111111111",
	email: "owner@example.invalid",
	mode: "ses-test",
	token: "a".repeat(64),
	subject: "[TESTE INTERNO] Ação",
	html: "<p>Olá</p>",
	sender: JSON.stringify({
		name: "Empresa",
		address: "sender@example.invalid",
	}),
	reply_to: "reply@example.invalid",
});
const binding = {
	region,
	owner: "owner@example.invalid",
	sender: "sender@example.invalid",
	configurationSet: "owner-test",
	appUrl: "https://posta.example.invalid/",
};

function parseHttp(bytes) {
	const split = bytes.indexOf("\r\n\r\n");
	const [start, ...lines] = bytes
		.subarray(0, split)
		.toString("ascii")
		.split("\r\n");
	const headers = {};
	for (const line of lines) {
		const colon = line.indexOf(":");
		const name = line.slice(0, colon);
		assert.equal(name, name.toLowerCase());
		assert.ok(!Object.hasOwn(headers, name), "header " + name + " is unique");
		headers[name] = line.slice(colon + 1).trim();
	}
	return { start, headers, body: bytes.subarray(split + 4) };
}

async function sdkBody() {
	const stopped = new Error("captured");
	let body;
	const sesClient = new SESv2Client({
		region,
		endpoint: "https://" + host,
		credentials: async () => credentials,
		maxAttempts: 1,
		requestHandler: {
			async handle(request) {
				body = request.body;
				throw stopped;
			},
		},
	});
	const delivery = createDeliveryCore(
		{
			APP_URL: binding.appUrl,
			VERIFIED_SENDER_EMAIL: binding.sender,
			SES_CONFIGURATION_SET: binding.configurationSet,
		},
		{
			mode: "ses",
			owner: job.email,
			status: () => ({ ready: false, testReady: true }),
			remaining: () => 1,
			refresh() {},
		},
		{ sesClient },
	);
	await assert.rejects(
		delivery.sendV2(captureAttemptDelivery(job, attemptId)),
		(error) => error === stopped,
	);
	sesClient.destroy();
	return JSON.parse(Buffer.from(body).toString("utf8"));
}

test("signed request: body equals the delivery-core SDK body and SigV4 equals the SDK signer", async () => {
	const { buildOwnerSesSendEmailRequest } = await import(
		"../server/intake/owner-ses-signed-request.mjs"
	);
	const now = new Date("2026-12-19T12:34:56.789Z");
	const bytes = buildOwnerSesSendEmailRequest({
		...binding,
		credentials,
		job,
		attemptId,
		now,
	});
	const { start, headers, body } = parseHttp(bytes);
	assert.equal(start, "POST /v2/email/outbound-emails HTTP/1.1");
	assert.equal(headers.host, host);
	assert.equal(headers["content-type"], "application/json");
	assert.equal(headers["content-length"], String(body.length));
	assert.equal(headers.connection, "close");
	assert.equal(headers["x-amz-date"], "20261219T123456Z");
	assert.equal(headers["x-amz-security-token"], credentials.sessionToken);
	assert.equal(
		headers["x-amz-content-sha256"],
		createHash("sha256").update(body).digest("hex"),
	);
	assert.ok(!Object.hasOwn(headers, "transfer-encoding"));
	assert.ok(
		isDeepStrictEqual(JSON.parse(body.toString("utf8")), await sdkBody()),
		"same SendEmail payload",
	);

	class Sha256 {
		constructor(secret) {
			this.hash = secret ? createHmac("sha256", secret) : createHash("sha256");
		}
		update(data) {
			this.hash.update(data);
		}
		async digest() {
			return new Uint8Array(this.hash.digest());
		}
	}
	const signer = new SignatureV4({
		credentials,
		region,
		service: "ses",
		sha256: Sha256,
	});
	const signed = await signer.sign(
		{
			method: "POST",
			protocol: "https:",
			hostname: host,
			path: "/v2/email/outbound-emails",
			query: {},
			headers: {
				host,
				"content-type": "application/json",
				"content-length": headers["content-length"],
			},
			body: body.toString("utf8"),
		},
		{ signingDate: now },
	);
	assert.equal(headers.authorization, signed.headers.authorization);
	assert.match(
		headers.authorization,
		/SignedHeaders=content-length;content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/,
	);
	assert.doesNotMatch(
		bytes.toString("latin1"),
		new RegExp(credentials.secretAccessKey),
	);
});

test("signed request: refuses oversized, header-unsafe and unbound inputs", async () => {
	const { buildOwnerSesSendEmailRequest } = await import(
		"../server/intake/owner-ses-signed-request.mjs"
	);
	const now = new Date();
	const base = { ...binding, credentials, job, attemptId, now };
	assert.ok(Buffer.isBuffer(buildOwnerSesSendEmailRequest(base)));
	for (const mutation of [
		{ job: { ...job, html: "x".repeat(9000) } },
		{ region: "us-east-2.evil" },
		{ attemptId: "not-a-uuid" },
		{ credentials: { ...credentials, sessionToken: "bad\r\nheader" } },
		{ credentials: { ...credentials, accessKeyId: "" } },
		{ now: new Date(Number.NaN) },
		{ now: Date.now() },
		{ job: { ...job, mode: "ses" } },
		{
			job: {
				...job,
				sender: JSON.stringify({ name: "x", address: "other@example.invalid" }),
			},
		},
	])
		assert.throws(
			() => buildOwnerSesSendEmailRequest({ ...base, ...mutation }),
			/owner SES request unavailable/,
		);
});

test("signed request: the owner address is the only admissible recipient", async () => {
	const { buildOwnerSesSendEmailRequest } = await import(
		"../server/intake/owner-ses-signed-request.mjs"
	);
	const base = { ...binding, credentials, job, attemptId, now: new Date() };
	const { body } = parseHttp(buildOwnerSesSendEmailRequest(base));
	assert.deepEqual(JSON.parse(body.toString("utf8")).Destination, {
		ToAddresses: [binding.owner],
	});
	// Everything else valid: only the recipient binding refuses.
	for (const mutation of [
		{ job: { ...job, email: "other@example.invalid" } },
		{ owner: "other@example.invalid" },
		{ owner: undefined },
		{ owner: "" },
		{ owner: "owner@example.invalid\r\nBcc: x@example.invalid" },
		{ job: { ...job, email: "Owner@example.invalid" } },
	])
		assert.throws(
			() => buildOwnerSesSendEmailRequest({ ...base, ...mutation }),
			/owner SES request unavailable/,
		);
	// The source stays the bound sender: a job claiming another From refuses.
	assert.throws(
		() =>
			buildOwnerSesSendEmailRequest({
				...base,
				job: {
					...job,
					sender: JSON.stringify({ name: "x", address: binding.owner }),
				},
			}),
		/owner SES request unavailable/,
	);
});

// ---------------------------------------------------------------------------
// Fail-closed no-network self-check (injected namespace views).

const devHeader =
	"Inter-|   Receive                                                |  Transmit\n" +
	" face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n";
const devLine = (name) =>
	name.padStart(6) +
	":       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0\n";
const routeHeader =
	"Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n";
const v6 = (dest, plen, flags, dev = "lo") =>
	dest +
	" " +
	plen +
	" " +
	"0".repeat(32) +
	" 00 " +
	"0".repeat(32) +
	" 00000000 00000001 00000000 " +
	flags +
	"       " +
	dev +
	"\n";
const v6Loopback = v6("0".repeat(31) + "1", "80", "80200001");
const v6Reject = v6("0".repeat(32), "00", "00200200");

const fallbackNames = [
	"tunl0",
	"gre0",
	"gretap0",
	"erspan0",
	"ip_vti0",
	"ip6_vti0",
	"sit0",
	"ip6tnl0",
	"ip6gre0",
];

// Injected namespace view: proc/{dev,route,ipv6_route} and sys/<name>/flags.
function namespace(files, flags = {}) {
	const dir = mkdtempSync(join(tmpdir(), "posta-v11-netns-"));
	mkdirSync(join(dir, "proc"));
	for (const [name, content] of Object.entries(files))
		if (content !== undefined) writeFileSync(join(dir, "proc", name), content);
	for (const [name, content] of Object.entries(flags)) {
		mkdirSync(join(dir, "sys", name), { recursive: true });
		if (content !== undefined)
			writeFileSync(join(dir, "sys", name, "flags"), content);
	}
	return dir;
}

test("no-network self-check accepts lo, down fallback tunnels and loopback or reject routes", async (t) => {
	const { assertOwnerSesNoNetwork } = await import(
		"../scripts/owner-ses-runtime-v11.mjs"
	);
	const clean = {
		dev: devHeader + devLine("lo"),
		route: routeHeader,
		ipv6_route: v6Reject + v6Loopback + v6Reject,
	};
	const tunnels = {
		...clean,
		dev: clean.dev + fallbackNames.map(devLine).join(""),
	};
	const down = Object.fromEntries(
		fallbackNames.map((name) => [name, "0x80\n"]),
	);
	const dirs = [];
	const check = (files, flags) => {
		const dir = namespace(files, flags);
		dirs.push(dir);
		return () => assertOwnerSesNoNetwork(join(dir, "proc"), join(dir, "sys"));
	};
	t.after(() => {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});
	assert.equal(check(clean)(), true);
	assert.equal(
		check({ ...clean, ipv6_route: undefined })(),
		true,
		"IPv6 disabled",
	);
	assert.equal(check(tunnels, down)(), true, "all nine fallback tunnels, down");
	assert.equal(
		check({ ...clean, dev: clean.dev + devLine("sit0") }, { sit0: "0x88" })(),
		true,
		"no newline",
	);
	for (const [label, files, flags] of [
		["fallback tunnel UP", tunnels, { ...down, gre0: "0x81\n" }],
		[
			"fallback tunnel UP (0x1)",
			{ ...clean, dev: clean.dev + devLine("tunl0") },
			{ tunl0: "0x1\n" },
		],
		["fallback flags unreadable", tunnels, { ...down, sit0: undefined }],
		[
			"fallback sys entry missing",
			{ ...clean, dev: clean.dev + devLine("tunl0") },
			{},
		],
		["fallback flags malformed", tunnels, { ...down, ip6gre0: "128\n" }],
		["fallback flags empty", tunnels, { ...down, ip6gre0: "" }],
		["fallback flags garbage", tunnels, { ...down, ip6gre0: "0x80 up\n" }],
		[
			"unknown tun0",
			{ ...clean, dev: clean.dev + devLine("tun0") },
			{ tun0: "0x1000\n" },
		],
		[
			"unknown eth0, down",
			{ ...clean, dev: clean.dev + devLine("eth0") },
			{ eth0: "0x1002\n" },
		],
		[
			"lookalike gre0x",
			{ ...clean, dev: clean.dev + devLine("gre0x") },
			{ gre0x: "0x80\n" },
		],
		[
			"lookalike sit1",
			{ ...clean, dev: clean.dev + devLine("sit1") },
			{ sit1: "0x80\n" },
		],
		[
			"duplicated fallback",
			{ ...clean, dev: clean.dev + devLine("gre0") + devLine("gre0") },
			{ gre0: "0x80\n" },
		],
		[
			"no lo",
			{ ...clean, dev: devHeader + devLine("tunl0") },
			{ tunl0: "0x80\n" },
		],
		["no interface", { ...clean, dev: devHeader }],
		["interface renamed", { ...clean, dev: devHeader + devLine("lo0") }],
		[
			"IPv4 route",
			{
				...clean,
				route:
					routeHeader +
					"lo\t0000007F\t00000000\t0001\t0\t0\t0\t000000FF\t0\t0\t0\n",
			},
		],
		[
			"IPv4 route via a down tunnel",
			{
				...tunnels,
				route:
					routeHeader +
					"tunl0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n",
			},
			down,
		],
		[
			"IPv6 global route",
			{
				...clean,
				ipv6_route:
					clean.ipv6_route + v6("20010db8" + "0".repeat(24), "20", "00000001"),
			},
		],
		[
			"IPv6 route on a tunnel",
			{ ...tunnels, ipv6_route: v6Reject.replace(" lo\n", " sit0\n") },
			down,
		],
		["missing dev", { ...clean, dev: undefined }],
		["missing route", { ...clean, route: undefined }],
		["garbled dev header", { ...clean, dev: "lo: 0\n" }],
		["garbled route header", { ...clean, route: "x\n" }],
	])
		assert.throws(check(files, flags), /owner SES service unavailable/, label);
});

test("no-network self-check on the real namespace: passes under --network none, fails closed off Linux", async () => {
	const { assertOwnerSesNoNetwork } = await import(
		"../scripts/owner-ses-runtime-v11.mjs"
	);
	if (process.platform !== "linux") {
		assert.throws(
			() => assertOwnerSesNoNetwork(),
			/owner SES service unavailable/,
		);
		return;
	}
	const names = readFileSync("/proc/self/net/dev", "ascii")
		.split("\n")
		.slice(2)
		.filter((line) => line.includes(":"))
		.map((line) => line.split(":")[0].trim());
	const others = names.filter((name) => name !== "lo");
	assert.ok(names.includes("lo"));
	for (const name of others) {
		assert.ok(fallbackNames.includes(name), name + " is a fallback tunnel");
		const flags = readFileSync("/sys/class/net/" + name + "/flags", "ascii");
		assert.equal(Number.parseInt(flags, 16) & 1, 0, name + " is down");
	}
	// Whether the fallback tunnels exist depends on the host kernel's loaded
	// modules (present on the local Docker VM, absent on CI runners); the
	// check must pass either way. Injected cases cover their presence.
	assert.equal(assertOwnerSesNoNetwork(), true);
});

// ---------------------------------------------------------------------------
// Production handoff port: real seqpacket pairs on Linux, no lab fixture.

test("writer handoff port refuses descriptors that are not pinned connected AF_UNIX seqpackets", async () => {
	const { createOwnerSesWriterHandoff, createOwnerSesWriterFirstWrite } =
		await import("../server/intake/operational-owner-ses-writer-handoff.mjs");
	for (const handoffFd of [0, 1, 2, -1, 3.5, "35", undefined]) {
		assert.throws(
			() => createOwnerSesWriterHandoff({ handoffFd, assertFence: () => true }),
			/first write unavailable/,
		);
	}
	assert.throws(
		() =>
			createOwnerSesWriterHandoff({ handoffFd: 40, assertFence: undefined }),
		/first write unavailable/,
	);
	assert.throws(
		() => createOwnerSesWriterFirstWrite(Object.freeze({}), () => ({})),
		/first write unavailable/,
	);
});

const launcher = `
import importlib.util, json, os, socket, subprocess, sys
node, child, scenario, writer_path, count = sys.argv[1:6]
pairs = [socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET) for _ in range(int(count))]
for sender, _ in pairs:
    sender.setblocking(False)
fill = 0
if scenario == 'eagain':
    # Fill the queue so the child's single writeSync fails with EAGAIN.
    for _ in range(100000):
        try:
            pairs[0][0].send(b'FILL' * 256)
            fill += 1
        except BlockingIOError:
            break
if scenario == 'peer-closed':
    pairs[0][1].close()
fds = [sender.fileno() for sender, _ in pairs]
run = subprocess.run([node, child, scenario, *map(str, fds)], pass_fds=fds, capture_output=True,
                     text=True, timeout=30, env=dict(os.environ))
spec = importlib.util.spec_from_file_location('posta_owner_ses_tls_writer_s2', writer_path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
frames = []
for sender, receiver in pairs:
    sender.close()
    got = []
    if receiver.fileno() < 0:
        frames.append(got)
        continue
    receiver.setblocking(False)
    while True:
        try:
            data = receiver.recv(65536)
        except BlockingIOError:
            break
        if not data:
            break
        if data == b'FILL' * 256:
            fill -= 1
            continue
        identity, request = module.parse_handoff(data, 'email.us-east-2.amazonaws.com')
        got.append({'identity': identity, 'requestBytes': len(request),
                    'attempt': b'"posta_attempt"' in request and identity['attemptId'].encode() in request})
    frames.append(got)
print(json.dumps({'status': run.returncode, 'stderr': run.stderr, 'child': run.stdout, 'frames': frames,
                  'unreadFill': fill}))
`;

function launch(scenario, pairs = 1) {
	const run = spawnSync(
		"/usr/bin/python3",
		[
			"-I",
			"-B",
			"-c",
			launcher,
			process.execPath,
			helper,
			scenario,
			writer,
			String(pairs),
		],
		{
			cwd: root,
			encoding: "utf8",
			timeout: 40000,
			env: {
				PATH: "/usr/bin:/bin",
				NODE_ENV: "test",
				POSTA_TEST_SLICE: "1",
				AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
				AWS_CONFIG_FILE: "/dev/null",
			},
		},
	);
	assert.ifError(run.error);
	assert.equal(run.status, 0, run.stderr);
	const result = JSON.parse(run.stdout);
	assert.equal(result.status, 0, result.stderr);
	const child = JSON.parse(result.child);
	assert.equal(child.guardArmed, true);
	assert.equal(child.guardHits, 0, "no IP-capable entry point was called");
	assert.equal(
		child.inetSockets,
		0,
		"no IP socket descriptor was ever held at exit",
	);
	return { frames: result.frames, child, unreadFill: result.unreadFill };
}

const identity = {
	installationId: "fixture",
	generationId: "generation",
	epochId: "epoch",
	attemptId,
	jobId: "11111111-1111-4111-8111-111111111111",
};
const uncertain = "owner SES first write uncertain",
	refused = "owner SES first write unavailable";

test(
	"without a fixture the runtime hands off exactly one frame and opens no IP socket",
	linux,
	() => {
		const { frames, child } = launch("runtime");
		assert.deepEqual(frames, [
			[{ identity, requestBytes: frames[0][0].requestBytes, attempt: true }],
		]);
		assert.ok(
			frames[0][0].requestBytes > 500 && frames[0][0].requestBytes <= 16384,
		);
		// A handoff is never an SES receipt: the coordinator gets a correlated uncertainty.
		assert.deepEqual([child.coordinatorFrames, child.providerId], [2, null]);
		assert.equal(child.error, "owner SES service unavailable");
	},
);

test("a coordinator refusal hands off no frame", linux, () => {
	const { frames, child } = launch("refused-job");
	assert.deepEqual(frames, [[]]);
	assert.deepEqual([child.coordinatorFrames, child.refusedFrame], [1, false]);
});

test(
	"double handoff and a resend after an uncertain handoff are refused",
	linux,
	() => {
		const { frames, child } = launch("double", 2);
		assert.deepEqual(child.results, [
			["first", uncertain],
			["outcome", "uncertain"],
			["again", refused],
			["successor", refused],
		]);
		assert.equal(frames[0].length, 1);
		assert.deepEqual(frames[1], []);
	},
);

for (const [scenario, label] of [
	["unauthorized", "authorization refused"],
	["fence", "fence lost"],
	["aborted", "aborted"],
	["malformed", "request outside the writer bounds"],
]) {
	test("no frame is handed off before authorization: " + label, linux, () => {
		const { frames, child } = launch(scenario);
		assert.deepEqual(frames, [[]]);
		assert.deepEqual(child.results.slice(0, 2), [
			["first", refused],
			["outcome", "spent"],
		]);
		if (scenario === "unauthorized")
			assert.deepEqual(child.results[2], ["again", refused]);
	});
}

test(
	"the runtime self-check refuses a namespace with a non-lo interface before any handoff",
	linux,
	() => {
		const { frames, child } = launch("netdev");
		assert.deepEqual(frames, [[]]);
		// Refused before the FD34 hello: no credential use, no coordinator frame.
		assert.deepEqual(
			[child.coordinatorFrames, child.error],
			[0, "owner SES service unavailable"],
		);
	},
);

test(
	"credentials that expire before authorize() are refused with no frame",
	linux,
	() => {
		const { frames, child } = launch("expired");
		assert.deepEqual(frames, [[]]);
		assert.deepEqual([child.coordinatorFrames, child.providerId], [2, null]);
	},
);

test(
	"an authorize callback that re-enters handOff never yields a second frame",
	linux,
	() => {
		const { frames, child } = launch("reenter", 2);
		assert.deepEqual(child.results, [
			["propagate", refused],
			["outcome", "spent"],
			["swallow", uncertain],
			["inner", refused],
			["outcome", "uncertain"],
		]);
		assert.deepEqual(
			frames.map((list) => list.length),
			[0, 1],
		);
	},
);

for (const [scenario, label] of [
	["eagain", "EAGAIN"],
	["peer-closed", "peer closed"],
]) {
	test(
		"a failed writeSync (" +
			label +
			") still ends uncertain with no second write",
		linux,
		() => {
			const { frames, child, unreadFill } = launch(scenario);
			assert.deepEqual(child.results, [
				["first", uncertain],
				["outcome", "uncertain"],
				["again", refused],
			]);
			assert.deepEqual(frames, [[]]);
			assert.equal(unreadFill, 0, "only the prefilled frames were queued");
		},
	);
}
