// Bundled and executed once by the Python dispatcher through a pinned FD.
// Destinations and credentials come exclusively from inherited descriptors.
import { createPrivateKey, X509Certificate } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import { createOperationalV2MediatorTransport } from "../server/intake/operational-v2-mediator-transport.mjs";
import { parseStrictJson } from "../server/intake/strict-json.mjs";
import { capturePlainData } from "../server/plain-data.mjs";

const unavailable = () => new Error("authority transport unavailable");
const FRAME_PROTOCOL = "POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1";

function credential(fd, limit) {
	const before = fstatSync(fd);
	if (
		!before.isFile() ||
		before.nlink !== 1 ||
		![0, process.getuid()].includes(before.uid) ||
		(before.mode & 0o7777) !== 0o400 ||
		!Number.isSafeInteger(before.size) ||
		before.size < 1 ||
		before.size > limit
	)
		throw unavailable();
	const bytes = Buffer.alloc(before.size);
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (count < 1) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd);
		if (
			[
				"dev",
				"ino",
				"mode",
				"uid",
				"gid",
				"nlink",
				"size",
				"mtimeMs",
				"ctimeMs",
			].some((field) => before[field] !== after[field])
		)
			throw unavailable();
		return bytes;
	} catch {
		bytes.fill(0);
		throw unavailable();
	}
}

async function inputFrame() {
	const chunks = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		size += chunk.length;
		if (size > 16384) throw unavailable();
		chunks.push(chunk);
	}
	const bytes = Buffer.concat(chunks);
	if (
		bytes.length < 1 ||
		bytes.at(-1) !== 10 ||
		bytes.subarray(0, -1).includes(10)
	)
		throw unavailable();
	const input = capturePlainData(
		parseStrictJson(bytes.subarray(0, -1), { maxBytes: 16384, maxDepth: 4 }),
		["protocol", "method", "body"],
	);
	if (
		Object.keys(input).length !== 3 ||
		input.protocol !== FRAME_PROTOCOL ||
		typeof input.method !== "string" ||
		typeof input.body !== "string"
	)
		throw unavailable();
	return input;
}

export async function runOperationalV2AuthorityTransportFromStdio(
	...unexpected
) {
	if (
		unexpected.length ||
		process.platform !== "linux" ||
		process.getuid() === 0 ||
		process.getuid() !== process.geteuid() ||
		process.getgid() !== process.getegid() ||
		process.argv.length !== 2 ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_PROCESS_ROLE !== "authority-v2-dispatch-transport" ||
		process.env.NODE_OPTIONS ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	let transport;
	let keyBytes;
	try {
		const config = capturePlainData(
			parseStrictJson(credential(23, 4096), { maxBytes: 4096, maxDepth: 4 }),
			["apiId", "certificateSha256", "identity", "origin", "timeoutMs"],
		);
		if (
			Object.keys(config).length !== 5 ||
			typeof config.certificateSha256 !== "string" ||
			!/^[a-f0-9]{64}$/.test(config.certificateSha256)
		)
			throw unavailable();
		keyBytes = credential(24, 16384);
		const privateKey = createPrivateKey(keyBytes);
		keyBytes.fill(0);
		const certificatePem = credential(25, 16384).toString("utf8");
		const certificate = new X509Certificate(certificatePem);
		if (
			certificate.fingerprint256.replaceAll(":", "").toLowerCase() !==
			config.certificateSha256
		)
			throw unavailable();
		const serverCaPem = credential(26, 65536).toString("utf8");
		const frame = await inputFrame();
		transport = createOperationalV2MediatorTransport({
			origin: config.origin,
			apiId: config.apiId,
			timeoutMs: config.timeoutMs,
			identity: config.identity,
			privateKey,
			certificatePem,
			serverCaPem,
		});
		const value = await transport.exchange(frame.method, frame.body);
		await new Promise((resolve, reject) =>
			process.stdout.write(`${JSON.stringify(value)}\n`, (error) =>
				error ? reject(error) : resolve(),
			),
		);
	} finally {
		keyBytes?.fill(0);
		await transport?.closeAndWait();
	}
}

try {
	await runOperationalV2AuthorityTransportFromStdio();
} catch {
	process.stderr.write("authority transport unavailable\n");
	process.exitCode = 1;
}
