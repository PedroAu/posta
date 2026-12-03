import { closeSync, writeSync } from "node:fs";
import { Socket } from "node:net";
import { createOperationalV2WitnessObserverClient } from "../../server/intake/operational-v2-witness-observer-client.mjs";
import { createOperationalV2WitnessRelay } from "../../server/intake/operational-v2-witness-relay.mjs";
import { WITNESS_CHANNEL_MAX_FRAME } from "../../server/intake/operational-v2-witness-channel-protocol.mjs";
import { parseStrictJson } from "../../server/intake/strict-json.mjs";
import { createOperationalV2AuthorityFixture } from "./operational-v2-authority-fixture.mjs";

const unavailable = () => new Error("witness channel linux relay unavailable");

if (
	process.platform !== "linux" ||
	process.argv.length !== 1 ||
	process.getuid?.() === 0 ||
	process.env.NODE_ENV !== "production" ||
	process.env.POSTA_PROCESS_ROLE !== "witness-observation-channel-fixture" ||
	!process.env.AWS_LAMBDA_FUNCTION_NAME
)
	throw unavailable();

const authority = await createOperationalV2AuthorityFixture();
const plans = Object.freeze({
	main: JSON.parse(authority.artifacts.mainPlanBytes.toString("utf8")),
	dlq: JSON.parse(authority.artifacts.dlqPlanBytes.toString("utf8")),
});
const pins = Object.freeze({
	main: JSON.parse(authority.artifacts.mainWitnessPinsBytes.toString("utf8")),
	dlq: JSON.parse(authority.artifacts.dlqWitnessPinsBytes.toString("utf8")),
});
const publicKeys = Object.freeze({
	main: authority.artifacts.mainWitnessPublicKeyPem.toString("utf8"),
	dlq: authority.artifacts.dlqWitnessPublicKeyPem.toString("utf8"),
});
const observer = (kind) =>
	createOperationalV2WitnessObserverClient({
		endpoint: authority.environment[`${kind}WitnessEndpoint`],
		serviceTokenClientId:
			authority.environment[`${kind}ServiceTokenClientId`],
		serviceTokenClientSecret:
			authority.environment[`${kind}ServiceTokenClientSecret`],
		timeoutMs: 1_000,
		maxResponseBytes: 16_384,
	});
const previousFetch = globalThis.fetch;
globalThis.fetch = authority.observerFetch;
const relay = createOperationalV2WitnessRelay({
	mainPlan: plans.main,
	dlqPlan: plans.dlq,
	mainObserver: observer("main"),
	dlqObserver: observer("dlq"),
	timeoutMs: 1_500,
});

const material = Buffer.from(
	JSON.stringify({
		main: { plan: plans.main, pins: pins.main, publicKeyPem: publicKeys.main },
		dlq: { plan: plans.dlq, pins: pins.dlq, publicKeyPem: publicKeys.dlq },
	}),
	"utf8",
);
try {
	let offset = 0;
	while (offset < material.length) {
		const count = writeSync(20, material, offset, material.length - offset);
		if (!Number.isSafeInteger(count) || count <= 0) throw unavailable();
		offset += count;
	}
} finally {
	material.fill(0);
	closeSync(20);
}

const channel = new Socket({ fd: 24, readable: true, writable: true });
let buffered = Buffer.alloc(0);
try {
	for await (const chunk of channel) {
		if (!(chunk instanceof Uint8Array)) throw unavailable();
		buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
		if (buffered.length > WITNESS_CHANNEL_MAX_FRAME) throw unavailable();
		while (true) {
			const newline = buffered.indexOf(10);
			if (newline < 0) break;
			if (newline + 1 > WITNESS_CHANNEL_MAX_FRAME) throw unavailable();
			const frame = buffered.subarray(0, newline);
			buffered = Buffer.from(buffered.subarray(newline + 1));
			const request = parseStrictJson(frame, {
				maxBytes: WITNESS_CHANNEL_MAX_FRAME,
				maxDepth: 16,
			});
			const response = await relay.observe(request);
			const bytes = Buffer.from(`${JSON.stringify(response)}\n`, "utf8");
			if (bytes.length > WITNESS_CHANNEL_MAX_FRAME) throw unavailable();
			await new Promise((resolve, reject) => {
				channel.write(bytes, (error) => (error ? reject(error) : resolve()));
			});
			bytes.fill(0);
		}
	}
	if (buffered.length !== 0) throw unavailable();
} finally {
	buffered.fill(0);
	channel.destroy();
	await relay.closeAndWait();
	globalThis.fetch = previousFetch;
}
