import { createPublicKey } from "node:crypto";
import { readFileSync } from "node:fs";
import {
	buildOperationalAuthorityHandoverClosedObservation,
	recoverOperationalAuthorityHandoverClosedFromReceipt,
} from "../../server/intake/operational-authority-handover-closed-transaction.mjs";

const [inputPath] = process.argv.slice(2);
if (!inputPath) throw new Error("handover recovery input unavailable");
const input = JSON.parse(readFileSync(inputPath, "utf8"));
const publicKey = createPublicKey({
	key: Buffer.from(input.publicKeyDer, "base64"),
	format: "der",
	type: "spki",
});
const verified = recoverOperationalAuthorityHandoverClosedFromReceipt({
	receipt: input.receipt,
	handoverId: input.handoverId,
	publicKey,
	expectedDigest: input.expectedDigest,
});
const observation =
	buildOperationalAuthorityHandoverClosedObservation(verified);
process.stdout.write(
	JSON.stringify({
		protocol: verified.payload.protocol,
		handoverId: verified.payload.handoverId,
		items: observation.TransactItems.length,
		frozen: Object.isFrozen(observation.TransactItems),
		retryPermitted: verified.retryPermitted,
		send: verified.send,
	}),
);
