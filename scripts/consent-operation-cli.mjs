#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The UUID is retained by the caller across uncertain replies. Session and
// evidence are read from stdin and never included in error diagnostics.
export async function run(argv, input, fetcher = fetch) {
	const [command, base, contact, operationId, ...extra] = argv;
	if (
		!["submit", "inspect", "close"].includes(command) ||
		extra.length ||
		!/^[A-Za-z0-9._:-]{1,128}$/.test(contact ?? "") ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
			operationId ?? "",
		)
	)
		throw new Error("Operação inválida.");
	const url = new URL(base);
	if (
		url.username ||
		url.password ||
		url.search ||
		url.hash ||
		url.pathname !== "/" ||
		!(
			url.protocol === "https:" ||
			(url.protocol === "http:" &&
				["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		)
	)
		throw new Error("Origem inválida.");
	if (
		typeof input?.session !== "string" ||
		!input.session ||
		Buffer.byteLength(input.session) > 4096 ||
		Array.from(input.session).some(
			(char) => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127,
		)
	)
		throw new Error("Sessão inválida.");
	const path = `/api/contacts/${encodeURIComponent(contact)}/consent-operations/${operationId}${command === "close" ? "/close" : ""}`;
	const response = await fetcher(new URL(path, url), {
		method: command === "inspect" ? "GET" : "POST",
		redirect: "error",
		headers: {
			origin: url.origin,
			cookie: `posta_session=${encodeURIComponent(input.session)}`,
			...(command === "inspect" ? {} : { "content-type": "application/json" }),
		},
		...(command === "inspect"
			? {}
			: {
					body: JSON.stringify(
						command === "submit"
							? {
									purpose: input.purpose,
									evidence: input.evidence,
									consentConfirmed: input.consentConfirmed,
								}
							: {},
					),
				}),
	});
	if (!response.ok)
		throw new Error(`Operação indisponível (HTTP ${response.status}).`);
	return response.json();
}

if (
	process.argv[1] &&
	resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
	try {
		process.stdout.write(
			`${JSON.stringify(await run(process.argv.slice(2), JSON.parse(readFileSync(0, "utf8"))))}\n`,
		);
	} catch {
		process.stderr.write(
			"Operação indisponível. Preserve a UUID para consulta ou repetição.\n",
		);
		process.exitCode = 1;
	}
}
