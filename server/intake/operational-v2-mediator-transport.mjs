// Internal transport owned by the durable dispatcher. It does not create an
// authority or a durable journal: the dispatcher must persist the exact body
// before calling exchange and must not expose this object to the coordinator.
import { request as httpsRequest } from "node:https";
import { performance } from "node:perf_hooks";
import { capturePlainData } from "../plain-data.mjs";
import {
	captureOperationalV2AuthorityRequest,
	captureOperationalV2AuthorityResponse,
	isOperationalV2AuthorityMutation,
} from "./operational-v2-authority-protocol.mjs";
import { createOperationalV2MediatorRequestSigner } from "./operational-v2-mediator-request-signer.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const transports = new WeakSet();
const unavailable = () =>
	new Error("operational v2 mediator transport unavailable");
const identityFields = [
	"installationId",
	"storeId",
	"generationId",
	"epochId",
	"rootVersion",
	"generationRecordSha256",
];
const gates = Object.freeze({
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	send: false,
});

export function createOperationalV2MediatorTransport(options) {
	const input = capturePlainData(options, [
		"origin",
		"apiId",
		"privateKey",
		"certificatePem",
		"serverCaPem",
		"timeoutMs",
		"identity",
	]);
	if (Object.keys(input).length !== 7) throw unavailable();
	const target = new URL(input.origin);
	if (
		target.protocol !== "https:" ||
		target.origin !== input.origin ||
		target.username ||
		target.password ||
		target.pathname !== "/" ||
		target.search ||
		target.hash ||
		/\.execute-api\.[a-z0-9-]+\.amazonaws\.com(?:\.cn)?$/.test(
			target.hostname,
		) ||
		typeof input.serverCaPem !== "string" ||
		!input.serverCaPem ||
		Buffer.byteLength(input.serverCaPem) > 65536 ||
		!Number.isSafeInteger(input.timeoutMs) ||
		input.timeoutMs < 1 ||
		input.timeoutMs > 30000
	)
		throw unavailable();
	// Capturing a configuration identity validates its syntax only. Its source
	// is the protected dispatcher release/credentials, not an HTTP request.
	const identity = captureOperationalV2AuthorityRequest("discoverPrepared", {
		protocol: "POSTA_AUTHORITY_RPC_V2",
		requestId: "00000000-0000-4000-8000-000000000000",
		identity: input.identity,
		payload: {},
	}).identity;
	const signer = createOperationalV2MediatorRequestSigner({
		privateKey: input.privateKey,
		certificatePem: input.certificatePem,
		apiId: input.apiId,
	});
	let tlsKey = input.privateKey.export({ type: "pkcs8", format: "pem" });
	let closed = false;
	let busy = false;
	let uncertain = false;
	let active;
	let pending;
	const transport = Object.freeze({
		async exchange(method, body) {
			const mutation = isOperationalV2AuthorityMutation(method);
			if (closed || busy || (uncertain && mutation)) throw unavailable();
			const started = performance.now();
			if (
				typeof body !== "string" ||
				Buffer.byteLength(body) > 8192 ||
				Buffer.from(body, "utf8").toString("utf8") !== body
			)
				throw unavailable();
			const captured = captureOperationalV2AuthorityRequest(
				method,
				parseStrictJson(Buffer.from(body, "utf8"), {
					maxBytes: 8192,
					maxDepth: 8,
				}),
			);
			if (
				identityFields.some(
					(field) => captured.identity[field] !== identity[field],
				) ||
				JSON.stringify(captured) !== body
			)
				throw unavailable();
			const path = `/v2/authority/${method}`;
			const signature = signer.sign(path, body);
			const remaining = input.timeoutMs - (performance.now() - started);
			if (remaining <= 0) throw unavailable();
			busy = true;
			let finish;
			pending = new Promise((resolve) => {
				finish = resolve;
			});
			let transportClosed = Promise.resolve();
			try {
				const bytes = await new Promise((resolve, reject) => {
					let count = 0;
					const chunks = [];
					const req = httpsRequest(
						{
							protocol: "https:",
							hostname: target.hostname,
							port: target.port || 443,
							path,
							method: "POST",
							key: tlsKey,
							cert: input.certificatePem,
							ca: input.serverCaPem,
							rejectUnauthorized: true,
							minVersion: "TLSv1.2",
							agent: false,
							headers: {
								"content-type": "application/json",
								"content-length": Buffer.byteLength(body),
								...signature,
							},
						},
						(res) => {
							if (
								res.statusCode !== 200 ||
								res.headers["content-encoding"] ||
								!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
									res.headers["content-type"] ?? "",
								)
							) {
								res.resume();
								req.destroy(unavailable());
								return;
							}
							const length = res.headers["content-length"];
							if (
								length !== undefined &&
								(typeof length !== "string" ||
									!/^(0|[1-9][0-9]*)$/.test(length) ||
									Number(length) > 8192)
							) {
								req.destroy(unavailable());
								return;
							}
							res.on("data", (chunk) => {
								count += chunk.length;
								if (count > 8192) req.destroy(unavailable());
								else chunks.push(chunk);
							});
							res.on("aborted", () => reject(unavailable()));
							res.on("error", reject);
							res.on("end", () => {
								if (length !== undefined && count !== Number(length))
									reject(unavailable());
								else resolve(Buffer.concat(chunks));
							});
						},
					);
					active = req;
					transportClosed = new Promise((resolve) =>
						req.once("close", resolve),
					);
					const timer = setTimeout(
						() => req.destroy(unavailable()),
						Math.ceil(remaining),
					);
					req.on("error", reject);
					req.on("close", () => clearTimeout(timer));
					if (closed) req.destroy(unavailable());
					else req.end(body);
				});
				if (closed || performance.now() - started >= input.timeoutMs)
					throw unavailable();
				const value = captureOperationalV2AuthorityResponse(
					method,
					captured,
					body,
					parseStrictJson(bytes, { maxBytes: 8192, maxDepth: 8 }),
				);
				if (
					closed ||
					performance.now() - started >= input.timeoutMs ||
					value.result.transport !== "RESPONSE_RECEIVED"
				)
					throw unavailable();
				return value;
			} catch {
				uncertain = true;
				throw unavailable();
			} finally {
				await transportClosed;
				busy = false;
				active = undefined;
				finish();
				pending = undefined;
			}
		},
		close() {
			if (busy) uncertain = true;
			closed = true;
			tlsKey = undefined;
			active?.destroy(unavailable());
		},
		async closeAndWait() {
			transport.close();
			if (pending) await pending;
			return transport.status();
		},
		status: () => Object.freeze({ closed, busy, uncertain, ...gates }),
	});
	transports.add(transport);
	return transport;
}

export function assertOperationalV2MediatorTransport(value) {
	if (!transports.has(value)) throw unavailable();
	return value;
}
