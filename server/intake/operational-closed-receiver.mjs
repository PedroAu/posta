// Fixed inherited socket responder for the CLOSED generation. Every request is
// answered 503 and no request field is admitted into domain code or storage.
import { createServer } from "node:http";
import { runOperationalClosedReceiverPeer } from "./operational-closed-peer.mjs";

const unavailable = () => new Error("operational closed receiver unavailable");

function publicFd() {
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.POSTA_CLOSED_ROLE !== "receiver" ||
		process.argv.length !== 2 ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!/^[3-9][0-9]*$/.test(process.env.POSTA_CLOSED_PUBLIC_FD ?? "")
	)
		throw unavailable();
	return Number.parseInt(process.env.POSTA_CLOSED_PUBLIC_FD, 10);
}

export async function runOperationalClosedReceiver() {
	const fd = publicFd();
	const server = createServer((request, response) => {
		request.resume();
		response.statusCode = 503;
		response.statusMessage = "Service Unavailable";
		response.setHeader("Cache-Control", "no-store");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader("Content-Type", "text/plain; charset=utf-8");
		response.setHeader("Connection", "close");
		response.end("Service Unavailable\n");
	});
	server.headersTimeout = 5_000;
	server.requestTimeout = 5_000;
	server.keepAliveTimeout = 1;
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen({ fd, exclusive: true }, resolve);
	});
	try {
		const peer = await runOperationalClosedReceiverPeer();
		return Object.freeze({ ...peer, httpStatus: 503 });
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}
