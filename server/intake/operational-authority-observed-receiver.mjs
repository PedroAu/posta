import { createServer } from "node:http";
import { runOperationalAuthorityObservedReceiver } from "./operational-authority-observed-peer.mjs";

export async function runOperationalAuthorityObservedPublicReceiver() {
	const raw = process.env.POSTA_CLOSED_PUBLIC_FD ?? "";
	if (!/^[3-9][0-9]*$/.test(raw))
		throw new Error("authority observed receiver unavailable");
	const server = createServer((request, response) => {
		request.resume();
		response.statusCode = 503;
		response.setHeader("Cache-Control", "no-store");
		response.setHeader("Referrer-Policy", "no-referrer");
		response.setHeader("Content-Type", "text/plain; charset=utf-8");
		response.setHeader("Connection", "close");
		response.end("Service Unavailable\n");
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen({ fd: Number(raw), exclusive: true }, resolve);
	});
	try {
		return await runOperationalAuthorityObservedReceiver();
	} finally {
		server.closeAllConnections();
		await new Promise((resolve) => server.close(resolve));
	}
}
