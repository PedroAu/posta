import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID, sign } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	grantExplicitConsent,
	insertBoundCampaignJob,
} from "../server/consent-ledger.mjs";
import { createStore } from "../server/db.mjs";
import { createNonceAllocator } from "../server/intake/envelope.mjs";
import { createOperationalClosedRecoveryReplayRoot } from "../server/intake/operational-closed-recovery-replay-root.mjs";
import { bindOperationalClosedRecoverySignals } from "../server/intake/operational-closed-recovery-replay-signals.mjs";
import {
	claimOperationalRecoveryHistoricalArchive,
	createOperationalRecoveryHistoricalArchiveFixture,
} from "../server/intake/operational-recovery-archive-engine.mjs";
import * as publicReplayCandidate from "../server/intake/operational-recovery-replay-candidate.mjs";
import * as publicReplayInputs from "../server/intake/operational-recovery-replay-inputs.mjs";
import {
	claimFinalizedOperationalRecoveryReplayV2ForStaging,
	inspectFinalizedOperationalRecoveryReplayV2ForStaging,
	openOperationalRecoveryReplayV2Copies,
	prepareOperationalRecoveryReplayV2Fixture,
} from "../server/intake/operational-recovery-replay-v2-engine.mjs";
import {
	claimFinalizedProtectedRecoveryReplayForStaging,
	claimProtectedRecoveryWorkspaceForReplay,
	finalizeProtectedRecoveryReplay,
	inspectFinalizedProtectedRecoveryReplayForStaging,
	openProtectedRecoveryReplayCopies,
	openProtectedRecoveryWorkspace,
	sealProtectedRecoveryReplayReport,
} from "../server/intake/operational-recovery-workspace-engine.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../server/intake/spool-sequence-candidate.mjs";
import { createSpoolStore } from "../server/intake/spool-store.mjs";
import { captureTokenReference } from "../server/intake/token-reference-snapshot.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { snsStringToSign } from "../server/ses-events.mjs";
import { runOperationalClosedRecoveryReplayFixture } from "./helpers/operational-closed-recovery-replay-fixture.mjs";
import { loadProtectedRecoveryCandidateFixture } from "./helpers/protected-recovery-candidate-fixture.mjs";
import { assertEmptyOrSqliteRuntimeWarning } from "./helpers/sqlite-runtime-stderr.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture({
	conflict = false,
	omitOrder = false,
	kind = "unsubscribe",
} = {}) {
	const parent = realpathSync(
		mkdtempSync(join(tmpdir(), "posta-closed-replay-")),
	);
	const sourceDirectory = join(parent, "source");
	const credentialDirectory = join(parent, "credentials");
	const workspaceRoot = join(parent, "workspaces");
	for (const directory of [sourceDirectory, credentialDirectory, workspaceRoot])
		mkdirSync(directory, { mode: 0o700 });
	const identity = {
		installationId: "install-a",
		tenantId: "tenant-a",
		storeId: "spool-a",
		generationId: randomUUID(),
		epochId: "key-epoch-a",
		policyVersion: "policy-a",
	};
	const mainPath = join(sourceDirectory, "main.sqlite");
	const spoolPath = join(sourceDirectory, "spool.sqlite");
	const dirtyPath = join(sourceDirectory, "generation.dirty");
	const store = createStore(mainPath);
	applyUp({
		db: store.db,
		databasePath: mainPath,
		migrations: await loadMigrations(),
		backupDirectory: join(parent, "migration-backups"),
		env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
	});
	const stamp = "2026-11-30T12:00:00.000Z";
	const token = "a".repeat(64);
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
	const consentEpoch = grantExplicitConsent(store.db, {
		tenant: identity.tenantId,
		contact: "contact-a",
		purpose: "marketing",
		actor: "owner",
		evidence: "synthetic",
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
	let archivedCertificate;
	let snsEnvelope;
	if (kind === "sns") {
		const keyPath = join(parent, "sns.key");
		const certificatePath = join(parent, "sns.pem");
		execFileSync(
			"openssl",
			[
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-nodes",
				"-keyout",
				keyPath,
				"-out",
				certificatePath,
				"-days",
				"2",
				"-subj",
				"/CN=sns.amazonaws.com",
			],
			{ stdio: "ignore" },
		);
		archivedCertificate = readFileSync(certificatePath, "utf8");
		store.db
			.prepare("UPDATE jobs SET provider_id=? WHERE id='job-a'")
			.run("provider-message-a");
		snsEnvelope = {
			Type: "Notification",
			Message: JSON.stringify({
				eventType: "Delivery",
				mail: { messageId: "provider-message-a" },
				delivery: { recipients: ["person@example.invalid"] },
			}),
			MessageId: "sns-message-a",
			Timestamp: new Date().toISOString(),
			TopicArn: "arn:aws:sns:us-east-2:620444453976:posta-ses-events",
			SignatureVersion: "2",
			Signature: "pending",
			SigningCertURL:
				"https://sns.us-east-2.amazonaws.com/SimpleNotificationService-archive.pem",
		};
		snsEnvelope.Signature = sign(
			"RSA-SHA256",
			Buffer.from(snsStringToSign(snsEnvelope)),
			readFileSync(keyPath),
		).toString("base64");
	}
	store.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
	store.db.close();

	const spool = new DatabaseSync(spoolPath);
	spool.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(spool);
	if (!omitOrder) initializeCandidateReceiptOrder(spool);
	spool.exec("COMMIT");
	const keys = {
		dedup: Buffer.alloc(32, 3),
		payload: Buffer.alloc(32, 4),
	};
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
		maxPayloadBytes: 16384,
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
	const plaintext =
		kind === "sns"
			? Buffer.from(JSON.stringify({ version: 1, envelope: snsEnvelope }))
			: captured.reference;
	const accepted = spoolStore.persist({
		kind,
		deliveryFields:
			kind === "sns"
				? [snsEnvelope.TopicArn, snsEnvelope.MessageId]
				: [captured.deliveryId],
		verifiedDigest: createHash("sha256").update(plaintext).digest(),
		plaintext,
	});
	if (!omitOrder)
		spool
			.prepare(
				"INSERT INTO intake_candidate_receipt_order(sequence,intent_id) VALUES(1,?)",
			)
			.run(accepted.id);
	if (conflict)
		spool
			.prepare("INSERT INTO intake_spool_conflicts VALUES(?,?)")
			.run(Buffer.alloc(32, 9), "synthetic-conflict");
	spool.exec("PRAGMA journal_mode=DELETE");
	spool.close();
	chmodSync(mainPath, 0o600);
	chmodSync(spoolPath, 0o600);
	writeFileSync(
		dirtyPath,
		`${JSON.stringify({
			boot: randomUUID(),
			generation: identity.generationId,
			invocation: "a".repeat(32),
			v: 1,
		})}\n`,
		{ mode: 0o600 },
	);
	const sourceHashes = {
		main: sha256(readFileSync(mainPath)),
		spool: sha256(readFileSync(spoolPath)),
		dirty: sha256(readFileSync(dirtyPath)),
	};
	const manifest = {
		version: 1,
		installationId: identity.installationId,
		storeId: identity.storeId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		policyVersion: identity.policyVersion,
		rootDigest: "1".repeat(64),
		bindingDigest: "2".repeat(64),
		mainSha256: sourceHashes.main,
		spoolSha256: sourceHashes.spool,
		dirtySha256: sourceHashes.dirty,
	};
	const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
	writeFileSync(
		join(credentialDirectory, "posta-recovery-manifest"),
		manifestBytes,
		{ mode: 0o400 },
	);
	chmodSync(credentialDirectory, 0o500);
	const candidate = loadProtectedRecoveryCandidateFixture({
		sourceDirectory,
		credentialDirectory,
		workspaceRoot,
	});
	const replayWorkspace = claimProtectedRecoveryWorkspaceForReplay(
		openProtectedRecoveryWorkspace(candidate),
	);
	const inputs = Object.freeze({
		identity: Object.freeze({
			version: 2,
			...identity,
			dlqSessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			rootVersion: "1",
			mainSha256: sourceHashes.main,
			spoolSha256: sourceHashes.spool,
			dirtySha256: sourceHashes.dirty,
			inventoryManifestSha256: sha256(manifestBytes),
			mainBindingDigest: manifest.bindingDigest,
		}),
		trust: Object.freeze({
			topicArn: "arn:aws:sns:us-east-2:620444453976:posta-ses-events",
			certificateFor(url) {
				if (
					kind !== "sns" ||
					url !== snsEnvelope.SigningCertURL ||
					!archivedCertificate
				)
					throw new Error("archived certificate unavailable");
				return archivedCertificate;
			},
		}),
		keyProvider: Object.freeze({
			readById(purpose, keyId, epochId) {
				if (keyId !== `${purpose}-key` || epochId !== identity.epochId)
					throw new Error("key unavailable");
				return Buffer.from(keys[purpose]);
			},
		}),
	});
	return {
		parent,
		sourceDirectory,
		credentialDirectory,
		workspaceRoot,
		mainPath,
		spoolPath,
		dirtyPath,
		identity,
		consentEpoch,
		accepted,
		sourceHashes,
		replayWorkspace,
		inputs,
		kind,
	};
}

function cleanup(f) {
	try {
		chmodSync(f.sourceDirectory, 0o700);
		chmodSync(f.credentialDirectory, 0o700);
		for (const path of [f.mainPath, f.spoolPath, f.dirtyPath])
			chmodSync(path, 0o600);
		chmodSync(join(f.credentialDirectory, "posta-recovery-manifest"), 0o600);
	} catch {}
	rmSync(f.parent, { recursive: true, force: true });
}

test("closed recovery replays an authenticated unsubscribe only on private copies", async () => {
	const f = await fixture();
	try {
		const result = await runOperationalClosedRecoveryReplayFixture({
			replayWorkspace: f.replayWorkspace,
			inputs: f.inputs,
		});
		assert.equal(result.phase, "COPY_REPLAYED_CLOSED");
		assert.equal(result.examined, 1);
		assert.equal(result.applied, 1);
		for (const gate of [
			"clean",
			"authorityCurrent",
			"authorityHeadVerified",
			"physicalTableBound",
			"externalOutcomeConfirmed",
			"admission",
			"ack",
			"deletePermitted",
			"send",
			"productionReady",
		])
			assert.equal(result[gate], false, gate);
		assert.deepEqual(
			{
				main: sha256(readFileSync(f.mainPath)),
				spool: sha256(readFileSync(f.spoolPath)),
				dirty: sha256(readFileSync(f.dirtyPath)),
			},
			f.sourceHashes,
		);
		const [workspaceName] = readdirSync(f.workspaceRoot);
		const workspace = join(f.workspaceRoot, workspaceName);
		const copiedMain = new DatabaseSync(join(workspace, "main.sqlite"), {
			readOnly: true,
		});
		const copiedSpool = new DatabaseSync(join(workspace, "spool.sqlite"), {
			readOnly: true,
		});
		try {
			assert.equal(
				copiedMain
					.prepare("SELECT status FROM contacts WHERE id='contact-a'")
					.get().status,
				"unsubscribed",
			);
			assert.equal(
				copiedMain
					.prepare(
						"SELECT current FROM intake_subscription_epochs WHERE epoch_id=?",
					)
					.get(f.consentEpoch).current,
				0,
			);
			assert.equal(
				copiedSpool
					.prepare("SELECT state FROM intake_spool_intents WHERE id=?")
					.get(f.accepted.id).state,
				"applied",
			);
		} finally {
			copiedSpool.close();
			copiedMain.close();
		}
		const report = JSON.parse(
			readFileSync(join(workspace, "replay-report.json"), "utf8"),
		);
		assert.equal(report.phase, "COPY_REPLAYED_CLOSED");
		assert.equal(report.copies.mainSha256, result.artifacts.mainSha256);
		assert.equal(report.copies.spoolSha256, result.artifacts.spoolSha256);
		const handoffBytes = readFileSync(join(workspace, "replay-handoff.json"));
		const handoff = JSON.parse(handoffBytes);
		assert.deepEqual(Object.keys(handoff), [
			"version",
			"protocol",
			"workspaceId",
			"installationId",
			"storeId",
			"generationId",
			"epochId",
			"policyVersion",
			"inventoryManifestSha256",
			"sourceMainSha256",
			"sourceSpoolSha256",
			"dirtySha256",
			"replayReportSha256",
			"replayedMainSha256",
			"replayedSpoolSha256",
			"phase",
		]);
		assert.equal(
			handoff.protocol,
			"OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V1",
		);
		assert.equal(handoff.phase, "COPY_REPLAYED_CLOSED");
		assert.equal(sha256(handoffBytes), result.artifacts.handoffSha256);
		assert.equal(
			Object.getPrototypeOf(result.artifacts.handoverCapability),
			null,
		);
		assert.equal(Object.isFrozen(result.artifacts.handoverCapability), true);
		const stagingSession = claimFinalizedProtectedRecoveryReplayForStaging(
			result.artifacts.handoverCapability,
		);
		assert.throws(
			() =>
				claimFinalizedProtectedRecoveryReplayForStaging(
					result.artifacts.handoverCapability,
				),
			/unavailable/,
		);
		const staged =
			inspectFinalizedProtectedRecoveryReplayForStaging(stagingSession);
		assert.deepEqual(staged.handoff, handoff);
		for (const gate of [
			"clean",
			"authorityCurrent",
			"authorityHeadVerified",
			"recoveryValidated",
			"recoveryPermitted",
			"activationPermitted",
			"admission",
			"ack",
			"deletePermitted",
			"retryPermitted",
			"send",
			"productionReady",
		])
			assert.equal(staged[gate], false, gate);
	} finally {
		cleanup(f);
	}
});

test("closed recovery consumes only an archive-derived V2 workspace and emits a V2 handoff", async () => {
	const f = await fixture();
	const before = {
		NODE_ENV: process.env.NODE_ENV,
		POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE,
	};
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	try {
		assert.throws(
			() => openOperationalRecoveryReplayV2Copies(f.replayWorkspace),
			/replay v2 unavailable/,
		);
		const archiveRoot = join(f.parent, "archives-v2");
		const workspaceRoot = join(f.parent, "workspaces-v2");
		mkdirSync(archiveRoot, { mode: 0o700 });
		mkdirSync(workspaceRoot, { mode: 0o700 });
		for (const path of [f.mainPath, f.spoolPath, f.dirtyPath])
			chmodSync(path, 0o400);
		writeFileSync(
			join(f.sourceDirectory, "inventory-manifest.json"),
			Buffer.from(
				`${JSON.stringify({
					version: 1,
					installationId: f.identity.installationId,
					storeId: f.identity.storeId,
					generationId: f.identity.generationId,
					epochId: f.identity.epochId,
					policyVersion: f.identity.policyVersion,
					rootDigest: "1".repeat(64),
					bindingDigest: "2".repeat(64),
					mainSha256: f.sourceHashes.main,
					spoolSha256: f.sourceHashes.spool,
					dirtySha256: f.sourceHashes.dirty,
				})}\n`,
			),
			{ mode: 0o400 },
		);
		chmodSync(join(f.sourceDirectory, "inventory-manifest.json"), 0o400);
		chmodSync(f.sourceDirectory, 0o500);
		assert.deepEqual(readdirSync(f.sourceDirectory).sort(), [
			"generation.dirty",
			"inventory-manifest.json",
			"main.sqlite",
			"spool.sqlite",
		]);
		assert.equal(lstatSync(f.sourceDirectory).mode & 0o777, 0o500);
		for (const name of readdirSync(f.sourceDirectory))
			assert.equal(
				lstatSync(join(f.sourceDirectory, name)).mode & 0o777,
				0o400,
				name,
			);
		const inventory = JSON.parse(
			readFileSync(join(f.sourceDirectory, "inventory-manifest.json"), "utf8"),
		);
		assert.equal(inventory.mainSha256, sha256(readFileSync(f.mainPath)));
		assert.equal(inventory.spoolSha256, sha256(readFileSync(f.spoolPath)));
		assert.equal(inventory.dirtySha256, sha256(readFileSync(f.dirtyPath)));
		const archive = createOperationalRecoveryHistoricalArchiveFixture({
			archiveRoot,
			sourceDirectory: f.sourceDirectory,
		});
		const replayWorkspace = prepareOperationalRecoveryReplayV2Fixture({
			archiveSession: claimOperationalRecoveryHistoricalArchive(archive),
			workspaceRoot,
		});
		const archiveDirectory = join(archiveRoot, readdirSync(archiveRoot)[0]);
		const archiveBefore = {
			main: sha256(readFileSync(join(archiveDirectory, "archive-main.sqlite"))),
			spool: sha256(
				readFileSync(join(archiveDirectory, "archive-spool.sqlite")),
			),
		};
		const result = await runOperationalClosedRecoveryReplayFixture({
			replayWorkspace,
			inputs: f.inputs,
		});
		assert.equal(result.phase, "COPY_REPLAYED_CLOSED");
		assert.equal(result.applied, 1);
		assert.ok(result.artifacts.handoverCapability);
		const inspected = inspectFinalizedOperationalRecoveryReplayV2ForStaging(
			claimFinalizedOperationalRecoveryReplayV2ForStaging(
				result.artifacts.handoverCapability,
			),
		);
		assert.equal(
			inspected.handoff.protocol,
			"OPERATIONAL_RECOVERY_REPLAY_HANDOFF_CLOSED_V2",
		);
		assert.equal(inspected.handoff.sourceMainSha256, f.sourceHashes.main);
		assert.notEqual(
			inspected.handoff.replayedMainSha256,
			inspected.handoff.sourceMainSha256,
		);
		assert.deepEqual(
			{
				main: sha256(
					readFileSync(join(archiveDirectory, "archive-main.sqlite")),
				),
				spool: sha256(
					readFileSync(join(archiveDirectory, "archive-spool.sqlite")),
				),
			},
			archiveBefore,
		);
	} finally {
		for (const [name, value] of Object.entries(before)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		cleanup(f);
	}
});

test("existing conflict blocks copy replay without changing the source", async () => {
	const f = await fixture({ conflict: true });
	try {
		const result = await runOperationalClosedRecoveryReplayFixture({
			replayWorkspace: f.replayWorkspace,
			inputs: f.inputs,
		});
		assert.equal(result.phase, "COPY_REPLAY_BLOCKED");
		assert.equal(result.blocker, "CONFLICT_PRESENT");
		assert.equal(result.examined, 0);
		assert.equal(Object.hasOwn(result.artifacts, "handoverCapability"), false);
		assert.equal(
			readdirSync(f.workspaceRoot).some((name) =>
				readdirSync(join(f.workspaceRoot, name)).includes(
					"replay-handoff.json",
				),
			),
			false,
		);
		assert.deepEqual(
			{
				main: sha256(readFileSync(f.mainPath)),
				spool: sha256(readFileSync(f.spoolPath)),
				dirty: sha256(readFileSync(f.dirtyPath)),
			},
			f.sourceHashes,
		);
	} finally {
		cleanup(f);
	}
});

test("replay finalization requires a branded possible report before durable handoff", async () => {
	const f = await fixture();
	try {
		openProtectedRecoveryReplayCopies(f.replayWorkspace);
		const report = {
			version: 1,
			phase: "COPY_REPLAYED_CLOSED",
			installationId: f.identity.installationId,
			tenantId: f.identity.tenantId,
			generationId: f.identity.generationId,
			policyVersion: f.identity.policyVersion,
			startedAt: "2026-11-30T12:00:00.000Z",
			finishedAt: "2026-11-30T12:00:01.000Z",
			batchLimit: 100,
			examined: 0,
			applied: 0,
			alreadyApplied: 0,
			quarantined: 0,
			deferred: 0,
			reconciliationRequired: true,
			clean: false,
			authorityCurrent: false,
			authorityHeadVerified: false,
			physicalTableBound: false,
			externalOutcomeConfirmed: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
			productionReady: false,
		};
		for (const invalid of [new Proxy(report, {}), { ...report, extra: true }])
			assert.throws(
				() => finalizeProtectedRecoveryReplay(f.replayWorkspace, invalid),
				/unavailable/,
			);
		const accessor = { ...report };
		Object.defineProperty(accessor, "phase", {
			get: () => "COPY_REPLAYED_CLOSED",
		});
		assert.throws(
			() => finalizeProtectedRecoveryReplay(f.replayWorkspace, accessor),
			/unavailable/,
		);
		for (const impossible of [
			{ ...report, deferred: 1 },
			{ ...report, examined: 101, applied: 101 },
			{ ...report, examined: 1 },
		])
			assert.throws(
				() =>
					sealProtectedRecoveryReplayReport(
						f.replayWorkspace,
						Object.freeze(impossible),
					),
				/unavailable/,
			);
		const [workspaceName] = readdirSync(f.workspaceRoot);
		assert.equal(
			readdirSync(join(f.workspaceRoot, workspaceName)).includes(
				"replay-report.json",
			),
			false,
		);
		assert.throws(
			() =>
				finalizeProtectedRecoveryReplay(
					f.replayWorkspace,
					Object.freeze(report),
				),
			/unavailable/,
		);
		const reportCapability = sealProtectedRecoveryReplayReport(
			f.replayWorkspace,
			Object.freeze(report),
		);
		const artifacts = finalizeProtectedRecoveryReplay(
			f.replayWorkspace,
			reportCapability,
		);
		assert.equal(Object.hasOwn(artifacts, "handoverCapability"), true);
	} finally {
		cleanup(f);
	}
});

test("staging claim rejects drift in replayed databases, report and handoff", async () => {
	for (const name of [
		"main.sqlite",
		"spool.sqlite",
		"replay-report.json",
		"replay-handoff.json",
	]) {
		const f = await fixture();
		try {
			const result = await runOperationalClosedRecoveryReplayFixture({
				replayWorkspace: f.replayWorkspace,
				inputs: f.inputs,
			});
			const [workspaceName] = readdirSync(f.workspaceRoot);
			const path = join(f.workspaceRoot, workspaceName, name);
			chmodSync(path, 0o600);
			writeFileSync(
				path,
				Buffer.concat([readFileSync(path), Buffer.from([0])]),
			);
			assert.throws(
				() =>
					claimFinalizedProtectedRecoveryReplayForStaging(
						result.artifacts.handoverCapability,
					),
				/unavailable/,
				name,
			);
		} finally {
			cleanup(f);
		}
	}
});

test("closed recovery verifies and replays an archived SNS signature offline", async () => {
	const f = await fixture({ kind: "sns" });
	try {
		const result = await runOperationalClosedRecoveryReplayFixture({
			replayWorkspace: f.replayWorkspace,
			inputs: f.inputs,
		});
		assert.equal(result.phase, "COPY_REPLAYED_CLOSED");
		assert.equal(result.examined, 1);
		assert.equal(result.applied, 1);
		assert.equal(result.externalOutcomeConfirmed, false);
		assert.equal(result.ack, false);
		assert.equal(result.deletePermitted, false);
		const [workspaceName] = readdirSync(f.workspaceRoot);
		const copiedMain = new DatabaseSync(
			join(f.workspaceRoot, workspaceName, "main.sqlite"),
			{ readOnly: true },
		);
		try {
			assert.equal(
				copiedMain
					.prepare("SELECT status FROM job_feedback WHERE job='job-a'")
					.get().status,
				"delivered",
			);
			assert.equal(
				copiedMain
					.prepare("SELECT COUNT(*) AS count FROM sns_event_identities")
					.get().count,
				1,
			);
		} finally {
			copiedMain.close();
		}
		assert.deepEqual(
			{
				main: sha256(readFileSync(f.mainPath)),
				spool: sha256(readFileSync(f.spoolPath)),
				dirty: sha256(readFileSync(f.dirtyPath)),
			},
			f.sourceHashes,
		);
	} finally {
		cleanup(f);
	}
});

test("missing receipt order and mismatched manifests write durable closed reports", async () => {
	const missingOrder = await fixture({ omitOrder: true });
	const mismatched = await fixture();
	try {
		const missingResult = await runOperationalClosedRecoveryReplayFixture({
			replayWorkspace: missingOrder.replayWorkspace,
			inputs: missingOrder.inputs,
		});
		const mismatchResult = await runOperationalClosedRecoveryReplayFixture({
			replayWorkspace: mismatched.replayWorkspace,
			inputs: Object.freeze({
				...mismatched.inputs,
				identity: Object.freeze({
					...mismatched.inputs.identity,
					mainSha256: "0".repeat(64),
				}),
			}),
		});
		for (const [fixtureState, result] of [
			[missingOrder, missingResult],
			[mismatched, mismatchResult],
		]) {
			assert.equal(result.phase, "COPY_REPLAY_BLOCKED");
			assert.equal(
				result.blocker,
				"PREFLIGHT_OR_REPLAY_UNAVAILABLE_OR_UNCERTAIN",
			);
			assert.equal(result.tenantId, null);
			const [workspaceName] = readdirSync(fixtureState.workspaceRoot);
			const report = JSON.parse(
				readFileSync(
					join(fixtureState.workspaceRoot, workspaceName, "replay-report.json"),
					"utf8",
				),
			);
			assert.equal(report.phase, "COPY_REPLAY_BLOCKED");
			assert.equal(report.reconciliationRequired, true);
			assert.equal(report.send, false);
		}
	} finally {
		cleanup(missingOrder);
		cleanup(mismatched);
	}
});

test("inode replacement invalidates replay lineage before any report is written", async () => {
	const f = await fixture();
	try {
		const [workspaceName] = readdirSync(f.workspaceRoot);
		const copiedMain = join(f.workspaceRoot, workspaceName, "main.sqlite");
		const displaced = `${copiedMain}.displaced`;
		await assert.rejects(
			runOperationalClosedRecoveryReplayFixture({
				replayWorkspace: f.replayWorkspace,
				inputs: f.inputs,
				shouldStop() {
					renameSync(copiedMain, displaced);
					writeFileSync(copiedMain, readFileSync(displaced), { mode: 0o600 });
					return false;
				},
			}),
			/unavailable/,
		);
		assert.equal(
			readdirSync(join(f.workspaceRoot, workspaceName)).includes(
				"replay-report.json",
			),
			false,
		);
	} finally {
		cleanup(f);
	}
});

test("SIGTERM and SIGINT request one coordinated closed stop", async () => {
	const source = new EventEmitter();
	let calls = 0;
	const binding = bindOperationalClosedRecoverySignals(
		Object.freeze({
			async stopAndWait() {
				calls += 1;
				return { phase: "COPY_REPLAY_BLOCKED" };
			},
		}),
		source,
	);
	source.emit("SIGTERM");
	source.emit("SIGINT");
	await binding.close();
	assert.equal(calls, 1);
	assert.equal(source.listenerCount("SIGTERM"), 0);
	assert.equal(source.listenerCount("SIGINT"), 0);
});

test("public replay surfaces stay narrow and the manual unit is networkless", () => {
	assert.deepEqual(Object.keys(publicReplayCandidate), [
		"loadProtectedRecoveryReplayCandidate",
	]);
	assert.deepEqual(Object.keys(publicReplayInputs), [
		"loadProtectedRecoveryReplayInputs",
	]);
	assert.throws(
		() => createOperationalClosedRecoveryReplayRoot({}, {}),
		/replay unavailable/,
	);
	const unit = readFileSync(
		join(
			process.cwd(),
			"infra/aws/candidates/paired/posta-coordinator-recovery-replay-only.service",
		),
		"utf8",
	);
	assert.match(unit, /^Type=oneshot$/m);
	assert.match(unit, /^User=posta-recovery$/m);
	assert.match(unit, /^PrivateNetwork=yes$/m);
	assert.match(unit, /^RestrictAddressFamilies=AF_UNIX$/m);
	assert.match(unit, /^Restart=no$/m);
	assert.match(unit, /^Conflicts=posta-coordinator-recovery-only\.service$/m);
	assert.match(unit, /^TimeoutStopSec=5min$/m);
	assert.match(unit, /^LoadCredentialEncrypted=posta-recovery-keyring:/m);
	assert.doesNotMatch(unit, /^\[Install\]$/m);
	assert.doesNotMatch(unit, /AWS_ACCESS_KEY_ID=/);
	assert.doesNotMatch(unit, /SEND_ENABLED=true|TEST_SEND_ENABLED=true/);
	const child = spawnSync(
		process.execPath,
		["scripts/posta-coordinator-recovery-replay-only.mjs"],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: { ...process.env, NODE_ENV: "production" },
			timeout: 5000,
		},
	);
	assert.equal(child.status, 1);
	assert.equal(child.stdout, "");
	assertEmptyOrSqliteRuntimeWarning(child.stderr);
});
