import { createPublicKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	closeOperationalV2WitnessChannel,
	loadOperationalV2WitnessChannel,
	observeOperationalV2WitnessChannel,
} from "../../server/intake/operational-v2-witness-channel.mjs";
import { verifyOperationalV2WitnessObservation } from "../../server/intake/operational-v2-witness-observation.mjs";

const unavailable = () => new Error("witness channel linux client unavailable");

if (
	process.platform !== "linux" ||
	process.argv.length !== 1 ||
	process.getuid?.() === 0
)
	throw unavailable();

let material;
try {
	const bytes = readFileSync(20);
	if (bytes.length < 1 || bytes.length > 65_536) throw unavailable();
	material = JSON.parse(bytes.toString("utf8"));
	bytes.fill(0);
} catch {
	throw unavailable();
}

const channel = loadOperationalV2WitnessChannel();
try {
	for (const [offset, kind] of ["main", "dlq"].entries()) {
		const selected = material?.[kind];
		if (!selected || selected.plan?.kind !== kind) throw unavailable();
		const challenge = randomBytes(32).toString("base64url");
		const request = {
			kind,
			challenge,
			operationId: selected.plan.operationId,
			minimumWitnessVersion: "0",
			expectedRootVersion: selected.plan.pending.rootVersion,
			expectedBindingDigest: selected.plan.pending.bindingDigest,
		};
		const signedObservation = await observeOperationalV2WitnessChannel(
			channel,
			request,
		);
		const verified = verifyOperationalV2WitnessObservation({
			raw: signedObservation,
			publicKey: createPublicKey(selected.publicKeyPem),
			pins: selected.pins,
			plan: selected.plan,
			canonicalPlan: Buffer.from(JSON.stringify(selected.plan)),
			challenge,
		});
		if (
			verified.observation.state.state !== "RESOLVED" ||
			verified.observation.state.kind !== kind ||
			verified.observation.head.witnessVersion !== "3" ||
			offset > 1
		)
			throw unavailable();
	}
} finally {
	await closeOperationalV2WitnessChannel(channel);
}

process.stdout.write(
	`${JSON.stringify({
		protocol: "POSTA_WITNESS_OBSERVE_CHANNEL_LINUX_FIXTURE_V1",
		observationsVerified: 2,
		production: false,
		clean: false,
		admission: false,
		ack: false,
		deletePermitted: false,
		send: false,
		productionReady: false,
	})}\n`,
);
