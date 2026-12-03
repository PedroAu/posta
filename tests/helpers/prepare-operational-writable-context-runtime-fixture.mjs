import { createHash } from "node:crypto";
import { chmodSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { FRESHNESS_JOURNAL_SCHEMA } from "../../server/intake/journal-schema.mjs";
import {
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "../../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../../server/intake/spool-schema.mjs";
import {
	initializeCandidateReceiptOrder,
} from "../../server/intake/spool-sequence-candidate.mjs";

if (
	process.platform !== "linux" ||
	process.getuid?.() === 0 ||
	process.env.NODE_ENV !== "test" ||
	process.env.POSTA_TEST_SLICE !== "1" ||
	process.argv.length !== 2
)
	throw new Error("writable context runtime fixture unavailable");

const spoolPath = "/var/lib/posta-intake-coordinator/spool.sqlite";
const credentialDirectory =
	"/run/credentials/posta-intake-coordinator.service";
const identity = Object.freeze({
	installationId: "fixture-installation",
	tenantId: "fixture-tenant",
	storeId: "spool",
	generationId: "fixture-generation-v2",
	epochId: "fixture-epoch-v2",
	policyVersion: "fixture-policy-v2",
});
const integrity = Buffer.alloc(32, 11);
const payload = Buffer.alloc(32, 12);
const reference = Buffer.alloc(32, 13);
const db = new DatabaseSync(spoolPath);
chmodSync(spoolPath, 0o600);
db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
initializeManagedSpoolSchema(db);
initializeCandidateReceiptOrder(db);
db.exec("COMMIT");
db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
let held = true;
db.exec("BEGIN");
const checkpoint = computeOperationalOrderedSpoolCommitmentV2(
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture({
		db,
		installationId: identity.installationId,
		storeId: identity.storeId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		policyVersion: identity.policyVersion,
		integrityKey: integrity,
		assertFence: () => held,
		maxRows: 100,
		maxBytes: 100_000,
	}),
);
db.exec("ROLLBACK");
const genesis = Object.freeze({
	position: "0",
	version: "42",
	commitment: "a".repeat(64),
	snapshot: checkpoint.commitment,
});
db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
	genesis.position,
	genesis.version,
	genesis.commitment,
	genesis.snapshot,
);
db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
db.close();
held = false;

for (const [name, bytes] of [
	["posta-intake-spool-integrity-key", integrity],
	["posta-intake-spool-payload-key", payload],
	["posta-intake-spool-reference-key", reference],
]) {
	const path = `${credentialDirectory}/${name}`;
	writeFileSync(path, bytes, { mode: 0o400 });
	chmodSync(path, 0o400);
}
const spoolStat = statSync(spoolPath, { bigint: true });
const anchor = {
	protocol: "POSTA_OPERATIONAL_WRITABLE_COORDINATOR_CONTEXT_V1",
	...identity,
	createdAt: "2026-12-02T12:00:00.000Z",
	spoolPath,
	spoolDev: String(spoolStat.dev),
	spoolIno: String(spoolStat.ino),
	integrityKeySha256: createHash("sha256").update(integrity).digest("hex"),
	payloadKeySha256: createHash("sha256").update(payload).digest("hex"),
	referenceKeySha256: createHash("sha256").update(reference).digest("hex"),
	payloadKeyId: "fixture-payload-key-v1",
	referenceKeyId: "fixture-reference-key-v1",
	genesisPosition: genesis.position,
	genesisVersion: genesis.version,
	genesisCommitment: genesis.commitment,
	genesisSnapshot: genesis.snapshot,
	maxRows: 100,
	maxBytes: 100_000,
	maxJournalEntries: 100,
};
const anchorPath = `${credentialDirectory}/posta-intake-spool-anchor`;
writeFileSync(anchorPath, `${JSON.stringify(anchor)}\n`, { mode: 0o400 });
chmodSync(anchorPath, 0o400);
integrity.fill(0);
payload.fill(0);
reference.fill(0);
