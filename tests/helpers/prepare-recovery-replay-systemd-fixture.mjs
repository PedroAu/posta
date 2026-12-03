// Disposable Linux/systemd fixture preparation for the closed replay unit.
// It writes only synthetic fixed paths after a container marker is verified.
import { execFileSync } from "node:child_process";
import {
	createHash,
	generateKeyPairSync,
	randomUUID,
	sign,
	X509Certificate,
} from "node:crypto";
import { chmodSync, chownSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
	grantExplicitConsent,
	insertBoundCampaignJob,
} from "../../server/consent-ledger.mjs";
import { createStore } from "../../server/db.mjs";
import { createNonceAllocator } from "../../server/intake/envelope.mjs";
import { recoveryClosedBindingBytesForFixture } from "../../server/intake/operational-recovery-replay-inputs-engine.mjs";
import { initializeManagedSpoolSchema } from "../../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../../server/intake/spool-sequence-candidate.mjs";
import { createSpoolStore } from "../../server/intake/spool-store.mjs";
import { captureTokenReference } from "../../server/intake/token-reference-snapshot.mjs";
import { applyUp, loadMigrations } from "../../server/migrations/runner.mjs";

const source = "/var/lib/posta-recovery/candidate";
const recovery = "/etc/posta/recovery";
const scratch = "/run/posta-recovery-replay-fixture";
const mainPath = `${source}/main.sqlite`;
const spoolPath = `${source}/spool.sqlite`;
const dirtyPath = `${source}/generation.dirty`;
const fail = () => new Error("recovery replay systemd fixture unavailable");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

if (
	process.platform !== "linux" ||
	process.geteuid?.() !== 0 ||
	process.env.NODE_ENV !== "test" ||
	process.env.POSTA_RECOVERY_REPLAY_FIXTURE !== "1" ||
	process.env.POSTA_TEST_SLICE !== "1" ||
	process.argv.length !== 2 ||
	readFileSync("/run/posta-recovery-replay-fixture-only", "utf8") !==
		"disposable-recovery-replay-only\n"
)
	throw fail();
const group = Number.parseInt(process.env.POSTA_RECOVERY_FIXTURE_GID ?? "", 10);
if (!Number.isSafeInteger(group) || group <= 0) throw fail();

const identity = {
	installationId: "fixture-install",
	tenantId: "fixture-tenant",
	storeId: "fixture-spool",
	dlqSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
	generationId: randomUUID(),
	epochId: "fixture-epoch",
	policyVersion: "fixture-policy",
	rootVersion: "1",
	mainBindingDigest: "1".repeat(64),
	dlqBindingDigest: "2".repeat(64),
};
const stamp = "2026-11-30T12:00:00.000Z";
const token = "a".repeat(64);
const store = createStore(mainPath);
applyUp({
	db: store.db,
	databasePath: mainPath,
	migrations: await loadMigrations(),
	backupDirectory: `${scratch}/migration-backups`,
	env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
});
store.db
	.prepare("INSERT INTO tenants VALUES(?,?,?,?)")
	.run(identity.tenantId, "Fixture", 0, "{}");
store.db
	.prepare("INSERT INTO users VALUES(?,?,?,?,?)")
	.run("owner", identity.tenantId, "owner@example.invalid", "Owner", "!");
store.db
	.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)")
	.run(
		"contact-a",
		identity.tenantId,
		"person@example.invalid",
		"Pessoa",
		"tag",
		"subscribed",
		1,
		"fixture",
		stamp,
	);
grantExplicitConsent(store.db, {
	tenant: identity.tenantId,
	contact: "contact-a",
	purpose: "marketing",
	actor: "owner",
	evidence: "synthetic systemd fixture",
	now: new Date(stamp),
});
store.db.exec("BEGIN");
try {
	insertBoundCampaignJob(store.db, {
		job: {
			id: "job-a",
			tenant: identity.tenantId,
			campaign: "campaign-a",
			contact: "contact-a",
			email: "person@example.invalid",
			status: "queued",
			mode: "ses",
			html: "",
			subject: "",
			sender: "",
			reply_to: "",
			token,
			created: stamp,
		},
		tenant: identity.tenantId,
		contact: "contact-a",
		purpose: "marketing",
		now: new Date(stamp),
	});
	store.db.exec("COMMIT");
} catch (error) {
	store.db.exec("ROLLBACK");
	throw error;
}
store.db.exec("BEGIN");
let captured;
try {
	captured = captureTokenReference({
		db: store.db,
		installationId: identity.installationId,
		tenantId: identity.tenantId,
		token,
		deliveryKey: Buffer.alloc(32, 7),
	});
} finally {
	store.db.exec("ROLLBACK");
}
store.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
store.db.close();

const spool = new DatabaseSync(spoolPath);
spool.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
initializeManagedSpoolSchema(spool);
initializeCandidateReceiptOrder(spool);
spool.exec("COMMIT");
const keys = { dedup: Buffer.alloc(32, 3), payload: Buffer.alloc(32, 4) };
createNonceAllocator(spool, undefined, "managed").initialize({
	installationId: identity.installationId,
	purpose: "payload",
	epochId: identity.epochId,
	prefix: Buffer.from([1, 2, 3, 4]),
});
const keyProvider = {
	activeWrite(_installationId, purpose) {
		return {
			key: Buffer.from(keys[purpose]),
			keyId: `${purpose}-key`,
			epochId: identity.epochId,
			proof: "fixture",
		};
	},
	readById(_installationId, purpose) {
		return { key: Buffer.from(keys[purpose]) };
	},
};
const spoolStore = createSpoolStore({
	db: spool,
	...identity,
	maxRecords: 10,
	maxPayloadBytes: 16_384,
	clock: { now: () => new Date(stamp) },
	keyProvider,
	attestationVerifier: {
		verifyWrite({ materialCommitment }) {
			return {
				valid: true,
				materialUnique: true,
				continuity: true,
				materialCommitment,
			};
		},
	},
	withIdentityLock: (_id, action) => action(),
	schemaMode: "managed",
});
const accepted = spoolStore.persist({
	kind: "unsubscribe",
	deliveryFields: [captured.deliveryId],
	verifiedDigest: createHash("sha256").update(captured.reference).digest(),
	plaintext: captured.reference,
});
spool
	.prepare(
		"INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(1,?)",
	)
	.run(accepted.id);
spool.exec("PRAGMA journal_mode=DELETE");
spool.close();

writeFileSync(
	dirtyPath,
	`${JSON.stringify({
		boot: randomUUID(),
		generation: identity.generationId,
		invocation: "a".repeat(32),
		v: 1,
	})}\n`,
	{ mode: 0o440 },
);
for (const path of [mainPath, spoolPath, dirtyPath]) {
	chownSync(path, 0, group);
	chmodSync(path, 0o440);
}
const sourceHashes = {
	main: sha256(readFileSync(mainPath)),
	spool: sha256(readFileSync(spoolPath)),
	dirty: sha256(readFileSync(dirtyPath)),
};
const inventoryManifest = {
	version: 1,
	installationId: identity.installationId,
	storeId: identity.storeId,
	generationId: identity.generationId,
	epochId: identity.epochId,
	policyVersion: identity.policyVersion,
	rootDigest: identity.mainBindingDigest,
	bindingDigest: identity.mainBindingDigest,
	mainSha256: sourceHashes.main,
	spoolSha256: sourceHashes.spool,
	dirtySha256: sourceHashes.dirty,
};
const inventoryBytes = canonical(inventoryManifest);
writeFileSync(`${recovery}/posta-recovery-manifest.json`, inventoryBytes, {
	mode: 0o400,
});

const certificateKeyPath = `${scratch}/sns.key`;
const certificatePath = `${scratch}/sns.pem`;
execFileSync(
	"openssl",
	[
		"req",
		"-x509",
		"-newkey",
		"rsa:2048",
		"-nodes",
		"-keyout",
		certificateKeyPath,
		"-out",
		certificatePath,
		"-days",
		"2",
		"-subj",
		"/CN=sns.amazonaws.com",
	],
	{ stdio: "ignore" },
);
const certificatePem = readFileSync(certificatePath, "utf8");
const certificate = new X509Certificate(certificatePem);
const observer = generateKeyPairSync("ed25519");
const publicKeyPem = observer.publicKey.export({ type: "spki", format: "pem" });
const signedBinding = (kind) => {
	const value = {
		version: 1,
		kind,
		installationId: identity.installationId,
		subjectId: kind === "main" ? identity.storeId : identity.dlqSessionId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		rootVersion: identity.rootVersion,
		bindingDigest:
			kind === "main" ? identity.mainBindingDigest : identity.dlqBindingDigest,
		phase: "CLOSED",
		observedStatus: "DYNAMO_OBSERVED_CLOSED",
		observedAt: stamp,
		observerKeyId: "observer-key-v1",
		authorityCurrent: false,
		authorityHeadVerified: false,
		physicalTableBound: false,
	};
	const signature = sign(
		null,
		recoveryClosedBindingBytesForFixture(value),
		observer.privateKey,
	).toString("base64url");
	return { ...value, signature, publicKeyPem };
};
const keyring = {
	version: 1,
	installationId: identity.installationId,
	entries: [
		{
			purpose: "dedup",
			keyId: "dedup-key",
			epochId: identity.epochId,
			material: keys.dedup.toString("base64url"),
		},
		{
			purpose: "payload",
			keyId: "payload-key",
			epochId: identity.epochId,
			material: keys.payload.toString("base64url"),
		},
	],
};
const trust = {
	version: 1,
	installationId: identity.installationId,
	region: "us-east-2",
	topicArn: "arn:aws:sns:us-east-2:620444453976:posta-ses-events",
	certificates: [
		{
			url: "https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem",
			sha256: sha256(certificate.raw),
			pem: certificatePem,
		},
	],
};
const replayInputs = {
	keyring: canonical(keyring),
	trust: canonical(trust),
	main: canonical(signedBinding("main")),
	dlq: canonical(signedBinding("dlq")),
};
const replayManifest = {
	version: 2,
	installationId: identity.installationId,
	tenantId: identity.tenantId,
	storeId: identity.storeId,
	dlqSessionId: identity.dlqSessionId,
	generationId: identity.generationId,
	epochId: identity.epochId,
	policyVersion: identity.policyVersion,
	rootVersion: identity.rootVersion,
	mainSha256: sourceHashes.main,
	spoolSha256: sourceHashes.spool,
	dirtySha256: sourceHashes.dirty,
	inventoryManifestSha256: sha256(inventoryBytes),
	keyringSha256: sha256(replayInputs.keyring),
	snsTrustSha256: sha256(replayInputs.trust),
	mainBindingSha256: sha256(replayInputs.main),
	dlqBindingSha256: sha256(replayInputs.dlq),
	mainBindingDigest: identity.mainBindingDigest,
	dlqBindingDigest: identity.dlqBindingDigest,
	observerPublicKeySha256: sha256(
		observer.publicKey.export({ type: "spki", format: "der" }),
	),
};
writeFileSync(
	`${recovery}/posta-recovery-replay-manifest.json`,
	canonical(replayManifest),
	{ mode: 0o400 },
);
writeFileSync(`${scratch}/keyring.json`, replayInputs.keyring, { mode: 0o600 });
for (const [name, bytes] of [
	["posta-recovery-sns-trust.json", replayInputs.trust],
	["posta-recovery-main-closed.json", replayInputs.main],
	["posta-recovery-dlq-closed.json", replayInputs.dlq],
]) {
	writeFileSync(`${recovery}/${name}`, bytes, { mode: 0o400 });
}
for (const path of [
	`${recovery}/posta-recovery-manifest.json`,
	`${recovery}/posta-recovery-replay-manifest.json`,
	`${recovery}/posta-recovery-sns-trust.json`,
	`${recovery}/posta-recovery-main-closed.json`,
	`${recovery}/posta-recovery-dlq-closed.json`,
]) {
	chownSync(path, 0, 0);
	chmodSync(path, 0o400);
}
keys.dedup.fill(0);
keys.payload.fill(0);
