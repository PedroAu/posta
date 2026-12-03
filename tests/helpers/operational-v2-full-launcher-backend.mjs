// Synthetic authority fixture shared by coordinator credentials and witness replies.
// It is test-only and never asserts production authority or external freshness.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import {
	artifactNames,
	createOperationalV2CoordinatorArtifactMaterial,
} from "./operational-v2-coordinator-artifact-material.mjs";
import { createOperationalV2AuthorityFixture } from "./operational-v2-authority-fixture.mjs";
import { createOperationalV2WitnessObserverClient } from "../../server/intake/operational-v2-witness-observer-client.mjs";
import { createOperationalV2WitnessRelay } from "../../server/intake/operational-v2-witness-relay.mjs";

const unavailable = () => new Error("full launcher backend fixture unavailable");
const directory = process.env.POSTA_FIXTURE_ARTIFACT_DIRECTORY;
const descriptor = Number(process.env.POSTA_FIXTURE_BACKEND_FD);
if (
	process.platform !== "linux" ||
	process.getuid?.() !== 0 ||
	process.env.NODE_ENV !== "production" ||
	process.env.AWS_LAMBDA_FUNCTION_NAME !== "posta-full-launcher-backend-fixture" ||
	!directory?.startsWith("/tmp/posta-full-launcher-") ||
	!Number.isSafeInteger(descriptor) ||
	descriptor < 3 ||
	process.argv.length !== 2
)
	throw unavailable();

mkdirSync(directory, { mode: 0o700 });
const authority = await createOperationalV2AuthorityFixture();
const { artifacts, anchor } =
	createOperationalV2CoordinatorArtifactMaterial(authority);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
for (const [key, suffix] of Object.entries(artifactNames)) {
	const bytes = Buffer.from(artifacts[key]);
	anchor[`${key}Sha256`] = hash(bytes);
	writeFileSync(`${directory}/posta-authority-v2-${suffix}`, bytes, {
		mode: 0o444,
		flag: "wx",
	});
}
const anchorBytes = Buffer.from(JSON.stringify(anchor));
writeFileSync(`${directory}/posta-authority-v2-anchor.json`, anchorBytes, {
	mode: 0o444,
	flag: "wx",
});
writeFileSync(`${directory}/anchor.sha256`, `${hash(anchorBytes)}\n`, {
	mode: 0o444,
	flag: "wx",
});

const plans = Object.freeze({
	main: JSON.parse(Buffer.from(artifacts.mainPlan).toString("utf8")),
	dlq: JSON.parse(Buffer.from(artifacts.dlqPlan).toString("utf8")),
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

const channel = new Socket({ fd: descriptor, readable: true, writable: true });
let buffered = Buffer.alloc(0);
let count = 0;
channel.write('{"fixtureAuthority":true,"ready":true}\n');
try {
	for await (const chunk of channel) {
		buffered = Buffer.concat([buffered, Buffer.from(chunk)]);
		if (buffered.length > 32_768) throw unavailable();
		for (;;) {
			const end = buffered.indexOf(10);
			if (end < 0) break;
			const request = JSON.parse(buffered.subarray(0, end).toString("utf8"));
			buffered = Buffer.from(buffered.subarray(end + 1));
			const response = await relay.observe(request);
			count += 1;
			channel.write(`${JSON.stringify(response)}\n`);
		}
	}
	if (buffered.length !== 0 || count !== 2) throw unavailable();
} finally {
	buffered.fill(0);
	channel.destroy();
	await relay.closeAndWait();
	globalThis.fetch = previousFetch;
}
