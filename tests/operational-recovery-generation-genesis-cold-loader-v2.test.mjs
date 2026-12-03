import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import { computeMainCommitment } from "../server/intake/main-checkpoint.mjs";
import {
	inspectOperationalRecoveryGenerationGenesisColdV2Fixture,
	loadOperationalRecoveryGenerationGenesisColdV2Fixture,
} from "../server/intake/operational-recovery-generation-genesis-cold-loader-v2.mjs";
import {
	computeCandidateOrderedSpoolCommitment,
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../server/intake/spool-sequence-candidate.mjs";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

const previous = Object.freeze({
	NODE_ENV: process.env.NODE_ENV,
	POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	AWS_LAMBDA_FUNCTION_NAME: process.env.AWS_LAMBDA_FUNCTION_NAME,
});

test.before(() => {
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});

test.after(() => {
	for (const [name, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

const identity = Object.freeze({
	installationId: "installation",
	mainStoreId: "main-store",
	spoolStoreId: "spool-store",
	generationId: "generation-v2",
	epochId: "epoch-v2",
	policyVersion: "policy-v2",
});
const markerBytes = Object.freeze({
	"generation-installation.dirty": Buffer.from(
		"POSTA_RECOVERY_GENERATION_GENESIS_DIRTY_V2\n",
	),
	"cold-reopen.required": Buffer.from(
		"POSTA_RECOVERY_GENERATION_COLD_REOPEN_REQUIRED_V2\n",
	),
	"reconciliation.required": Buffer.from(
		"POSTA_RECOVERY_RECONCILIATION_REQUIRED_V2\n",
	),
	"authority-finalization.required": Buffer.from(
		"POSTA_RECOVERY_AUTHORITY_FINALIZATION_REQUIRED_V2\n",
	),
});

function sha256(bytes) {
	return createHash("sha256").update(bytes).digest("hex");
}

function h(value) {
	return value.repeat(64);
}

function canonical(value) {
	return Buffer.from(`${JSON.stringify(value)}\n`);
}

function exactKey(byte) {
	return new Uint8Array(32).fill(byte);
}

function write(path, bytes, mode) {
	writeFileSync(path, bytes, { mode });
	chmodSync(path, mode);
	return bytes;
}

function createMain(path, key, { position = "0" } = {}) {
	const db = new DatabaseSync(path);
	db.exec(`CREATE TABLE jobs(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT);
		CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT, UNIQUE(tenant,email));
		CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT,payload_digest BLOB,applied_at TEXT);
		${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	db.exec("BEGIN");
	const snapshot = computeMainCommitment({
		db,
		...identity,
		storeId: identity.mainStoreId,
		integrityKey: key,
		assertFence: () => true,
		maxRows: 1_000,
		maxBytes: 1_000_000,
	}).commitment;
	db.exec("ROLLBACK");
	const genesis = Object.freeze({
		position,
		version: "7",
		commitment: h("a"),
		snapshot,
	});
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	db.close();
	chmodSync(path, 0o600);
	return genesis;
}

function createSpool(path, key, { candidateSnapshot = false } = {}) {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	db.exec("COMMIT; BEGIN");
	const options = {
		db,
		installationId: identity.installationId,
		storeId: identity.spoolStoreId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		policyVersion: identity.policyVersion,
		integrityKey: key,
		assertFence: () => true,
		maxRows: 1_000,
		maxBytes: 1_000_000,
	};
	const snapshot = candidateSnapshot
		? computeCandidateOrderedSpoolCommitment(options).commitment
		: computeOperationalOrderedSpoolCommitmentV2(
				prepareOperationalOrderedSpoolCheckpointV2ContextFixture(options),
			).commitment;
	db.exec("ROLLBACK");
	const genesis = Object.freeze({
		position: "0",
		version: "8",
		commitment: h("b"),
		snapshot,
	});
	db.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position,
		genesis.version,
		genesis.commitment,
		genesis.snapshot,
	);
	db.close();
	chmodSync(path, 0o600);
	return genesis;
}

function fixture({
	candidateSnapshot = false,
	nonzeroPosition = false,
	swappedClasses = false,
} = {}) {
	const root = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-genesis-cold-v2-")),
	);
	chmodSync(root, 0o700);
	const installedCandidateId = "generation-genesis-v2-fixture1";
	const directory = join(root, installedCandidateId);
	mkdirSync(directory, { mode: 0o700 });
	chmodSync(directory, 0o700);
	const mainKey = exactKey(3);
	const spoolKey = exactKey(4);
	const mainPath = join(directory, "main.sqlite");
	const spoolPath = join(directory, "spool.sqlite");
	const mainGenesis = createMain(mainPath, mainKey, {
		position: nonzeroPosition ? "1" : "0",
	});
	const spoolGenesis = createSpool(spoolPath, spoolKey, { candidateSnapshot });
	for (const [name, bytes] of Object.entries(markerBytes))
		write(join(directory, name), bytes, 0o400);
	const common = Object.freeze({
		candidateId: swappedClasses
			? "generation-v2-fixture1"
			: "generation-install-v2-fixture1",
		installedCandidateId,
		predecessorPackageId: swappedClasses
			? "generation-install-v2-fixture1"
			: "generation-v2-fixture1",
		candidateSealSha256: h("c"),
		genesisBindingSha256: h("d"),
	});
	const lineage = Object.freeze({
		stagingId: swappedClasses ? "archive-fixture1" : "staging-v2-fixture1",
		stagingSealedSha256: h("e"),
		archiveId: swappedClasses ? "recovery-v2-fixture1" : "archive-fixture1",
		workspaceId: swappedClasses
			? "staging-v2-fixture1"
			: "recovery-v2-fixture1",
	});
	const started = write(
		join(directory, "genesis-installation.started"),
		canonical({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_STARTED_CLOSED_V2",
			...common,
			originalMainSha256: h("1"),
			originalSpoolSha256: h("2"),
			...lineage,
			generationGenesesInstalled: false,
			generationColdReopened: false,
		}),
		0o400,
	);
	const mainInstalled = write(
		join(directory, "main-genesis.installed"),
		canonical({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_MAIN_GENESIS_INSTALLED_CLOSED_V2",
			candidateId: common.candidateId,
			installedCandidateId,
			...mainGenesis,
			generationColdReopened: false,
		}),
		0o400,
	);
	const spoolInstalled = write(
		join(directory, "spool-genesis.installed"),
		canonical({
			version: 2,
			protocol: "OPERATIONAL_RECOVERY_SPOOL_GENESIS_INSTALLED_CLOSED_V2",
			candidateId: common.candidateId,
			installedCandidateId,
			...spoolGenesis,
			checkpointProtocol: "OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
			generationColdReopened: false,
		}),
		0o400,
	);
	const mainStat = statSync(mainPath);
	const spoolStat = statSync(spoolPath);
	const validated = write(
		join(directory, "genesis-installation.validated"),
		canonical({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_INSTALLATION_VALIDATED_CLOSED_V2",
			...common,
			...identity,
			...lineage,
			mainDevice: String(mainStat.dev),
			mainInode: String(mainStat.ino),
			mainSize: String(mainStat.size),
			mainSha256: sha256(readFileSync(mainPath)),
			spoolDevice: String(spoolStat.dev),
			spoolInode: String(spoolStat.ino),
			spoolSize: String(spoolStat.size),
			spoolSha256: sha256(readFileSync(spoolPath)),
			mainJournalVerified: true,
			spoolJournalVerified: true,
			generationGenesesInstalled: true,
			generationPackageBound: false,
			generationColdReopened: false,
			finalSealProduced: false,
		}),
		0o400,
	);
	const phaseSeal = write(
		join(directory, "generation-genesis.validated.sealed"),
		canonical({
			version: 2,
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_VALIDATED_PHASE_SEALED_CLOSED_V2",
			...common,
			...identity,
			...lineage,
			startedSha256: sha256(started),
			mainGenesisInstalledSha256: sha256(mainInstalled),
			spoolGenesisInstalledSha256: sha256(spoolInstalled),
			validatedSha256: sha256(validated),
			mainSha256: sha256(readFileSync(mainPath)),
			spoolSha256: sha256(readFileSync(spoolPath)),
			dirtySha256: sha256(markerBytes["generation-installation.dirty"]),
			coldReopenRequiredSha256: sha256(markerBytes["cold-reopen.required"]),
			reconciliationRequiredSha256: sha256(
				markerBytes["reconciliation.required"],
			),
			authorityFinalizationRequiredSha256: sha256(
				markerBytes["authority-finalization.required"],
			),
			generationGenesesInstalled: true,
			generationPackageBound: false,
			generationColdReopened: false,
			finalSealProduced: false,
		}),
		0o400,
	);
	const referenceBytes = canonical({
		version: 2,
		protocol:
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_PHASE_REFERENCE_CLOSED_V2",
		installedCandidateId,
		phaseSealSha256: sha256(phaseSeal),
	});
	return {
		root,
		directory,
		mainPath,
		spoolPath,
		referenceBytes,
		mainKey,
		spoolKey,
		input: {
			installationRoot: root,
			referenceBytes,
			newMainIntegrityKey: mainKey,
			newSpoolIntegrityKey: spoolKey,
			assertFence: () => true,
			maxRows: 1_000,
			maxBytes: 1_000_000,
			maxJournalEntries: 1_000,
		},
	};
}

function cleanup(f) {
	f.mainKey.fill(0);
	f.spoolKey.fill(0);
	rmSync(f.root, { recursive: true, force: true });
}

test("cold loader independently reopens the sealed genesis phase and stays closed", async () => {
	const f = fixture();
	try {
		const capability =
			await loadOperationalRecoveryGenerationGenesisColdV2Fixture(f.input);
		assert.deepEqual(Object.keys(capability), []);
		const result =
			inspectOperationalRecoveryGenerationGenesisColdV2Fixture(capability);
		assert.equal(
			result.protocol,
			"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_FIXTURE_V2",
		);
		assert.equal(result.phaseSealValidated, true);
		assert.equal(result.mainJournalVerified, true);
		assert.equal(result.spoolJournalVerified, true);
		assert.equal(
			result.spoolCheckpointProtocol,
			"OPERATIONAL_ORDERED_SPOOL_CHECKPOINT_V2",
		);
		assert.equal(result.generationGenesesInstalled, true);
		assert.equal(result.generationColdReopened, true);
		assert.equal(result.fixtureOnly, true);
		assert.equal(result.provenanceVerified, false);
		for (const gate of [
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
		])
			assert.equal(result[gate], false, gate);
		assert.throws(
			() =>
				inspectOperationalRecoveryGenerationGenesisColdV2Fixture(capability),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("a fresh process cold-loads serialized phase inputs without producer capabilities", () => {
	const f = fixture();
	try {
		const environment = {
			...process.env,
			NODE_ENV: "test",
			POSTA_TEST_SLICE: "1",
		};
		delete environment.AWS_LAMBDA_FUNCTION_NAME;
		const child = spawnSync(
			process.execPath,
			[
				join(
					process.cwd(),
					"tests/helpers/run-operational-recovery-generation-genesis-cold-loader-v2-subprocess.mjs",
				),
			],
			{
				cwd: process.cwd(),
				env: environment,
				encoding: "utf8",
				input: JSON.stringify({
					installationRoot: f.root,
					referenceBase64: f.referenceBytes.toString("base64"),
					mainKeyHex: Buffer.from(f.mainKey).toString("hex"),
					spoolKeyHex: Buffer.from(f.spoolKey).toString("hex"),
				}),
				timeout: 10_000,
			},
		);
		assert.equal(child.status, 0, child.stderr);
		assertEmptyOrSqliteRuntimeWarning(child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), {
			protocol:
				"OPERATIONAL_RECOVERY_GENERATION_GENESIS_COLD_REOPENED_FIXTURE_V2",
			fixtureOnly: true,
			provenanceVerified: false,
			generationColdReopened: true,
			gatesClosed: true,
		});
	} finally {
		cleanup(f);
	}
});

test("cold loader rejects partial, pending, extra and sidecar layouts", async (t) => {
	for (const kind of ["partial", "pending", "extra", "sidecar"])
		await t.test(kind, async () => {
			const f = fixture();
			try {
				if (kind === "partial")
					rmSync(join(f.directory, "generation-genesis.validated.sealed"));
				if (kind === "pending")
					renameSync(
						join(f.directory, "generation-genesis.validated.sealed"),
						join(f.directory, "generation-genesis.validation-pending"),
					);
				if (kind === "extra")
					write(join(f.directory, "unexpected"), Buffer.from("x"), 0o400);
				if (kind === "sidecar")
					write(`${f.mainPath}-wal`, Buffer.from("x"), 0o600);
				await assert.rejects(
					loadOperationalRecoveryGenerationGenesisColdV2Fixture(f.input),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("cold loader rejects database, marker and directory drift while validation is running", async (t) => {
	for (const kind of ["database", "marker", "directory"])
		await t.test(kind, async () => {
			const f = fixture();
			try {
				const pending = loadOperationalRecoveryGenerationGenesisColdV2Fixture(
					f.input,
				);
				if (kind === "directory") {
					const replacement = `${f.directory}.replacement`;
					const displaced = `${f.directory}.displaced`;
					mkdirSync(replacement, { mode: 0o700 });
					for (const name of readdirSync(f.directory))
						renameSync(join(f.directory, name), join(replacement, name));
					renameSync(f.directory, displaced);
					renameSync(replacement, f.directory);
				} else {
					const path =
						kind === "database"
							? f.mainPath
							: join(f.directory, "reconciliation.required");
					const bytes = readFileSync(path);
					bytes[bytes.length - 1] ^= 1;
					if (kind === "marker") chmodSync(path, 0o600);
					writeFileSync(path, bytes);
				}
				await assert.rejects(pending, /unavailable/);
			} finally {
				cleanup(f);
			}
		});
});

test("cold loader rejects fully resealed non-genesis heads and swapped identifier classes", async (t) => {
	for (const kind of ["position", "classes"])
		await t.test(kind, async () => {
			const f = fixture({
				nonzeroPosition: kind === "position",
				swappedClasses: kind === "classes",
			});
			try {
				await assert.rejects(
					loadOperationalRecoveryGenerationGenesisColdV2Fixture(f.input),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("cold loader rejects inode substitution, wrong keys and candidate spool snapshot", async (t) => {
	for (const kind of ["inode", "key", "candidate"])
		await t.test(kind, async () => {
			const f = fixture({ candidateSnapshot: kind === "candidate" });
			try {
				if (kind === "inode") {
					const replacement = `${f.mainPath}.replacement`;
					write(replacement, readFileSync(f.mainPath), 0o600);
					renameSync(replacement, f.mainPath);
				}
				const input =
					kind === "key"
						? { ...f.input, newMainIntegrityKey: exactKey(9) }
						: f.input;
				await assert.rejects(
					loadOperationalRecoveryGenerationGenesisColdV2Fixture(input),
					/unavailable/,
				);
			} finally {
				cleanup(f);
			}
		});
});

test("cold loader rejects forged references, extras and foreign capabilities", async () => {
	const f = fixture();
	try {
		const reference = JSON.parse(f.referenceBytes);
		const forged = canonical({ ...reference, phaseSealSha256: h("f") });
		await assert.rejects(
			loadOperationalRecoveryGenerationGenesisColdV2Fixture({
				...f.input,
				referenceBytes: forged,
			}),
			/unavailable/,
		);
		await assert.rejects(
			loadOperationalRecoveryGenerationGenesisColdV2Fixture({
				...f.input,
				unexpected: true,
			}),
			/unavailable/,
		);
		assert.throws(
			() =>
				inspectOperationalRecoveryGenerationGenesisColdV2Fixture(
					Object.freeze(Object.create(null)),
				),
			/unavailable/,
		);
	} finally {
		cleanup(f);
	}
});

test("cold loader is unavailable in production and Lambda contexts", async () => {
	const f = fixture();
	try {
		process.env.NODE_ENV = "production";
		await assert.rejects(
			loadOperationalRecoveryGenerationGenesisColdV2Fixture(f.input),
			/unavailable/,
		);
		process.env.NODE_ENV = "test";
		process.env.AWS_LAMBDA_FUNCTION_NAME = "fixture";
		await assert.rejects(
			loadOperationalRecoveryGenerationGenesisColdV2Fixture(f.input),
			/unavailable/,
		);
	} finally {
		process.env.NODE_ENV = "test";
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		cleanup(f);
	}
});
