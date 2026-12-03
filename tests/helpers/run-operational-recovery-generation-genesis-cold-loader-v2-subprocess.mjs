import { readFileSync } from "node:fs";
import {
	inspectOperationalRecoveryGenerationGenesisColdV2Fixture,
	loadOperationalRecoveryGenerationGenesisColdV2Fixture,
} from "../../server/intake/operational-recovery-generation-genesis-cold-loader-v2.mjs";

const fields = Object.freeze([
	"installationRoot",
	"referenceBase64",
	"mainKeyHex",
	"spoolKeyHex",
]);
const falseGates = Object.freeze([
	"generationPackageBound",
	"finalSealProduced",
	"stagingPackageBound",
	"physicalTableBound",
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"recoveryPermitted",
	"activationPermitted",
	"clean",
	"admission",
	"ack",
	"deletePermitted",
	"retryPermitted",
	"send",
	"production",
	"productionReady",
]);

function decodeHex(value) {
	if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
		throw new Error();
	const result = new Uint8Array(32);
	for (let index = 0; index < result.length; index += 1)
		result[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
	return result;
}

function decodeBase64(value) {
	if (
		typeof value !== "string" ||
		value.length < 4 ||
		value.length > 5_464 ||
		!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
			value,
		)
	)
		throw new Error();
	const result = Buffer.from(value, "base64");
	if (result.toString("base64") !== value) throw new Error();
	return result;
}

let mainKey;
let spoolKey;
let referenceBytes;
try {
	const bytes = readFileSync(0);
	if (bytes.length < 2 || bytes.length > 16_384) throw new Error();
	const input = JSON.parse(
		new TextDecoder("utf-8", { fatal: true }).decode(bytes),
	);
	if (
		!input ||
		Object.getPrototypeOf(input) !== Object.prototype ||
		Object.keys(input).sort().join("\0") !== [...fields].sort().join("\0") ||
		typeof input.installationRoot !== "string"
	)
		throw new Error();
	mainKey = decodeHex(input.mainKeyHex);
	spoolKey = decodeHex(input.spoolKeyHex);
	referenceBytes = decodeBase64(input.referenceBase64);
	const capability =
		await loadOperationalRecoveryGenerationGenesisColdV2Fixture({
			installationRoot: input.installationRoot,
			referenceBytes,
			newMainIntegrityKey: mainKey,
			newSpoolIntegrityKey: spoolKey,
			assertFence: () => true,
			maxRows: 1_000,
			maxBytes: 1_000_000,
			maxJournalEntries: 1_000,
		});
	const result =
		inspectOperationalRecoveryGenerationGenesisColdV2Fixture(capability);
	if (
		result.fixtureOnly !== true ||
		result.provenanceVerified !== false ||
		result.generationColdReopened !== true ||
		falseGates.some((gate) => result[gate] !== false)
	)
		throw new Error();
	process.stdout.write(
		`${JSON.stringify({
			protocol: result.protocol,
			fixtureOnly: result.fixtureOnly,
			provenanceVerified: result.provenanceVerified,
			generationColdReopened: result.generationColdReopened,
			gatesClosed: true,
		})}\n`,
	);
} catch {
	process.exitCode = 1;
} finally {
	mainKey?.fill(0);
	spoolKey?.fill(0);
	referenceBytes?.fill(0);
}
