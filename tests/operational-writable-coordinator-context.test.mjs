import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import {
	chmodSync,
	constants,
	mkdirSync,
	mkdtempSync,
	openSync,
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
import { frame } from "../server/intake/envelope.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../server/intake/journal-schema.mjs";
import {
	consumeOperationalWritableCoordinatorContext,
	loadOperationalWritableCoordinatorContext,
	operationalWritableCoordinatorContextIdentity,
} from "../server/intake/operational-writable-coordinator-context.mjs";
import {
	bindOperationalWritableCoordinatorAuthorityFixture,
	issueOperationalWritableAuthorityObservationFixture,
	loadOperationalWritableCoordinatorContextFixture,
} from "../server/intake/operational-writable-coordinator-context-engine.mjs";
import {
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../server/intake/spool-schema.mjs";
import {
	appendCandidateReceiptOrder,
	initializeCandidateReceiptOrder,
} from "../server/intake/spool-sequence-candidate.mjs";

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
	tenantId: "tenant",
	storeId: "spool",
	generationId: "generation-v2",
	epochId: "epoch-v2",
	policyVersion: "policy-v2",
});

function fixture({ committed = false, sameKeys = false } = {}) {
	const root = realpathSync(
		mkdtempSync(join(realpathSync(tmpdir()), "posta-writable-context-")),
	);
	const spoolDirectory = join(root, "spool");
	const credentialDirectory = join(root, "credentials");
	mkdirSync(spoolDirectory, { mode: 0o700 });
	mkdirSync(credentialDirectory, { mode: 0o700 });
	const spoolPath = join(spoolDirectory, "spool.sqlite");
	const db = new DatabaseSync(spoolPath);
	chmodSync(spoolPath, 0o600);
	db.exec(
		"PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE",
	);
	initializeManagedSpoolSchema(db);
	initializeCandidateReceiptOrder(db);
	if (committed) {
		db.prepare(
			"INSERT INTO intake_spool_intents VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
		).run(
			"intent-committed",
			identity.installationId,
			identity.tenantId,
			identity.generationId,
			"sns",
			identity.policyVersion,
			Buffer.from("delivery-committed"),
			Buffer.alloc(32, 1),
			"payload-key-v1",
			identity.epochId,
			Buffer.alloc(12, 2),
			Buffer.from("ciphertext"),
			Buffer.alloc(16, 3),
			"2026-12-01T12:00:00.000Z",
			"pending",
		);
		appendCandidateReceiptOrder(db, "intent-committed");
	}
	db.exec("COMMIT");
	db.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	const integrity = Buffer.alloc(32, 11);
	const payload =
		sameKeys === "integrity-payload"
			? Buffer.from(integrity)
			: Buffer.alloc(32, 12);
	const reference =
		sameKeys === "integrity-reference"
			? Buffer.from(integrity)
			: sameKeys === "payload-reference"
				? Buffer.from(payload)
				: Buffer.alloc(32, 13);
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
	if (committed) {
		const entry = Object.freeze({
			position: "1",
			version: "44",
			operationId: "committed-intent",
			operationType: "intent",
			previousCommitment: genesis.commitment,
			snapshot: genesis.snapshot,
		});
		const commitment = createHmac("sha256", integrity)
			.update(
				frame([
					"posta/freshness-journal/ordered-operational/v2",
					identity.installationId,
					identity.storeId,
					identity.generationId,
					identity.epochId,
					identity.policyVersion,
					entry.previousCommitment,
					entry.operationId,
					entry.operationType,
					entry.position,
					entry.version,
					entry.snapshot,
				]),
			)
			.digest("hex");
		db.prepare("INSERT INTO posta_freshness_log VALUES(?,?,?,?,?,?,?)").run(
			entry.position,
			entry.version,
			entry.operationId,
			entry.operationType,
			entry.previousCommitment,
			entry.snapshot,
			commitment,
		);
		db.prepare(
			"UPDATE posta_freshness_head SET position=?,version=?,commitment=?,snapshot=? WHERE singleton=1",
		).run(entry.position, entry.version, commitment, entry.snapshot);
	}
	db.close();
	const names = operationalWritableCoordinatorContextIdentity().credentialNames;
	for (const [name, bytes] of [
		[names.integrity, integrity],
		[names.payload, payload],
		[names.reference, reference],
	]) {
		const path = join(credentialDirectory, name);
		writeFileSync(path, bytes, { mode: 0o400 });
		chmodSync(path, 0o400);
	}
	const spoolStat = statSync(spoolPath, { bigint: true });
	const anchor = {
		protocol: "POSTA_OPERATIONAL_WRITABLE_COORDINATOR_CONTEXT_V1",
		...identity,
		createdAt: "2026-12-01T12:00:00.000Z",
		spoolPath,
		spoolDev: String(spoolStat.dev),
		spoolIno: String(spoolStat.ino),
		integrityKeySha256: createHash("sha256").update(integrity).digest("hex"),
		payloadKeySha256: createHash("sha256").update(payload).digest("hex"),
		referenceKeySha256: createHash("sha256").update(reference).digest("hex"),
		payloadKeyId: "payload-key-v1",
		referenceKeyId: "reference-key-v1",
		genesisPosition: genesis.position,
		genesisVersion: genesis.version,
		genesisCommitment: genesis.commitment,
		genesisSnapshot: genesis.snapshot,
		maxRows: 100,
		maxBytes: 100_000,
		maxJournalEntries: 100,
	};
	const anchorPath = join(credentialDirectory, names.anchor);
	writeFileSync(anchorPath, `${JSON.stringify(anchor)}\n`, { mode: 0o400 });
	chmodSync(anchorPath, 0o400);
	const serializableInput = Object.freeze({
		credentialDirectory,
		spoolPath,
		expectedUid: process.getuid(),
		expectedGid: process.getgid(),
	});
	return {
		root,
		spoolPath,
		credentialDirectory,
		anchorPath,
		names,
		serializableInput,
		openInput() {
			return Object.freeze({
				...serializableInput,
				spoolFd: openSync(
					spoolPath,
					constants.O_RDWR | constants.O_NOFOLLOW | constants.O_CLOEXEC,
				),
			});
		},
		release() {
			held = false;
		},
		close() {
			held = false;
			integrity.fill(0);
			payload.fill(0);
			reference.fill(0);
			rmSync(root, { recursive: true, force: true });
		},
	};
}

const gates = Object.freeze([
	"authorityCurrent",
	"authorityHeadVerified",
	"recoveryValidated",
	"recoveryPermitted",
	"activationPermitted",
	"clean",
	"admission",
	"httpAcknowledgementPermitted",
	"ack",
	"deletePermitted",
	"retryPermitted",
	"send",
	"production",
	"productionReady",
]);

function assertClosed(value) {
	for (const gate of gates) assert.equal(value[gate], false, gate);
	assert.equal(value.sourceCoverageVerified, false);
	assert.equal(value.replayCoverageVerified, false);
	assert.equal(value.mainDatabaseAvailable, false);
	assert.equal(value.sesCredentialsAvailable, false);
	assert.equal(value.sqsCredentialsAvailable, false);
}

function canonicalAuthorityValue(value) {
	return Buffer.from(
		`${JSON.stringify(
			Object.fromEntries(
				Object.keys(value)
					.sort()
					.map((field) => [field, value[field]]),
			),
		)}\n`,
		"ascii",
	);
}

function authorityObservation(f, mutateAnchor = (value) => value) {
	const db = new DatabaseSync(f.spoolPath, { readOnly: true });
	let head;
	try {
		head = db
			.prepare(
				"SELECT position,commitment FROM posta_freshness_head WHERE singleton=1",
			)
			.get();
	} finally {
		db.close();
	}
	const uid = process.getuid?.() || 1;
	const anchor = mutateAnchor({
		protocol: "POSTA_INTAKE_AUTHORITY_UNIX_CLOSED_V1",
		installationId: identity.installationId,
		storeId: identity.storeId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		headPosition: head.position,
		headCommitment: head.commitment,
		clientUid: uid,
		serverUid: uid,
		databasePath: "/var/lib/posta-intake-authority/authority.sqlite",
		socketPath: "/run/posta-intake-authority/fence.sock",
	});
	const key = Buffer.alloc(32, 29);
	const result = spawnSync(
		"python3",
		["tests/helpers/posta-intake-authority-observation-fixture.py"],
		{
			cwd: process.cwd(),
			encoding: "utf8",
			env: {
				...process.env,
				NODE_ENV: "test",
				POSTA_TEST_SLICE: "1",
			},
			input: `${JSON.stringify({
				anchor,
				database: join(f.root, "authority.sqlite"),
				keyHex: key.toString("hex"),
			})}\n`,
		},
	);
	assert.equal(result.status, 0, result.stderr);
	return Object.freeze({
		anchor: Object.freeze(anchor),
		key: new Uint8Array(key),
		envelope: Object.freeze(JSON.parse(result.stdout)),
	});
}

test("zero-arg production surface exposes only a pinned CLOSED context", async () => {
	assert.equal(loadOperationalWritableCoordinatorContext.length, 0);
	assert.deepEqual(
		Object.keys(
			await import(
				"../server/intake/operational-writable-coordinator-context.mjs"
			),
		),
		[
			"consumeOperationalWritableCoordinatorContext",
			"loadOperationalWritableCoordinatorContext",
			"operationalWritableCoordinatorContextIdentity",
		],
	);
	await assert.rejects(
		loadOperationalWritableCoordinatorContext(),
		/unavailable/,
	);
	const identity = operationalWritableCoordinatorContextIdentity();
	assert.equal(identity.unit, "posta-intake-coordinator.service");
	assert.equal(
		identity.spoolPath,
		"/var/lib/posta-intake-coordinator/spool.sqlite",
	);
});

test("fixture pins private ownership, operational journal and all gates closed", async () => {
	const f = fixture();
	let context;
	try {
		context = consumeOperationalWritableCoordinatorContext(
			await loadOperationalWritableCoordinatorContextFixture(f.openInput()),
		);
		const state = context.status();
		assert.equal(state.writableSpoolPinned, true);
		assert.equal(state.journalValidationObserved, true);
		assert.equal(state.journalVerified, false);
		assert.equal(state.journalAuthenticatedUnderCurrentWriteBarrier, false);
		assert.equal(state.sqliteWriteBarrierHeld, false);
		assert.equal(state.temporalClaimOnly, true);
		assert.equal(state.journalEntriesObserved, 0);
		assert.equal(state.identitySeparated, false);
		assertClosed(state);
		assert.deepEqual(Object.keys(context), ["status", "close"]);
		const closed = context.close();
		assert.equal(closed.closed, true);
		assertClosed(closed);
	} finally {
		context?.close();
		f.close();
	}
});

test("fixture binds a read-only writer observation to the current journal head and stays CLOSED", async () => {
	const f = fixture({ committed: true });
	let context;
	try {
		const authorityCapability =
			issueOperationalWritableAuthorityObservationFixture(
				authorityObservation(f),
			);
		const contextCapability = await loadOperationalWritableCoordinatorContextFixture(
			f.openInput(),
		);
		assert.equal(
			bindOperationalWritableCoordinatorAuthorityFixture(
				contextCapability,
				authorityCapability,
			),
			contextCapability,
		);
		context = consumeOperationalWritableCoordinatorContext(contextCapability);
		const state = context.status();
		assert.equal(state.journalEntriesObserved, 1);
		assert.equal(state.authorityObservationAuthenticated, true);
		assert.equal(state.authorityObservationReadOnly, true);
		assertClosed(state);
		const closed = context.close();
		assert.equal(closed.authorityObservationAuthenticated, false);
		assert.equal(closed.authorityObservationReadOnly, true);
		assertClosed(closed);
		const authorityDb = new DatabaseSync(join(f.root, "authority.sqlite"), {
			readOnly: true,
		});
		try {
			assert.equal(
				authorityDb.prepare("SELECT COUNT(*) AS count FROM operations").get()
					.count,
				0,
			);
		} finally {
			authorityDb.close();
		}
	} finally {
		context?.close();
		f.close();
	}
});

test("authority observation refuses stale head, divergent identity and replayed capability", async () => {
	for (const mutateAnchor of [
		(anchor) => ({ ...anchor, generationId: "other-generation" }),
		(anchor) => ({
			...anchor,
			headPosition: "0",
			headCommitment: "a".repeat(64),
		}),
	]) {
		const f = fixture({ committed: true });
		try {
			const authorityCapability =
				issueOperationalWritableAuthorityObservationFixture(
					authorityObservation(f, mutateAnchor),
				);
			const contextCapability =
				await loadOperationalWritableCoordinatorContextFixture(f.openInput());
			assert.throws(
				() =>
					bindOperationalWritableCoordinatorAuthorityFixture(
						contextCapability,
						authorityCapability,
					),
				/unavailable/,
			);
			assert.throws(
				() => consumeOperationalWritableCoordinatorContext(contextCapability),
				/unavailable/,
			);
		} finally {
			f.close();
		}
	}

	const first = fixture();
	const second = fixture();
	let firstContext;
	try {
		const authorityCapability =
			issueOperationalWritableAuthorityObservationFixture(
				authorityObservation(first),
			);
		const firstCapability =
			await loadOperationalWritableCoordinatorContextFixture(first.openInput());
		bindOperationalWritableCoordinatorAuthorityFixture(
			firstCapability,
			authorityCapability,
		);
		firstContext = consumeOperationalWritableCoordinatorContext(firstCapability);
		const secondCapability =
			await loadOperationalWritableCoordinatorContextFixture(second.openInput());
		assert.throws(
			() =>
				bindOperationalWritableCoordinatorAuthorityFixture(
					secondCapability,
					authorityCapability,
				),
			/unavailable/,
		);
		assert.throws(
			() => consumeOperationalWritableCoordinatorContext(secondCapability),
			/unavailable/,
		);
		assert.equal(firstContext.status().authorityObservationAuthenticated, true);
	} finally {
		firstContext?.close();
		first.close();
		second.close();
	}
});

test("authority observation rejects uncertain, forged, accessor and proxy evidence", () => {
	const f = fixture();
	try {
		const valid = authorityObservation(f);
		const uncertainBody = {
			...valid.envelope.body,
			remoteState: "UNCERTAIN",
		};
		const uncertain = {
			anchor: valid.anchor,
			key: valid.key,
			envelope: {
				body: uncertainBody,
				mac: createHmac("sha256", Buffer.from(valid.key))
					.update(canonicalAuthorityValue(uncertainBody))
					.digest("hex"),
			},
		};
		assert.throws(
			() => issueOperationalWritableAuthorityObservationFixture(uncertain),
			/unavailable/,
		);
		assert.throws(
			() =>
				issueOperationalWritableAuthorityObservationFixture({
					...valid,
					envelope: { ...valid.envelope, mac: "0".repeat(64) },
				}),
			/unavailable/,
		);
		assert.throws(
			() =>
				issueOperationalWritableAuthorityObservationFixture(
					new Proxy(valid, {}),
				),
			/unavailable/,
		);
		assert.throws(
			() =>
				issueOperationalWritableAuthorityObservationFixture({
					get anchor() {
						throw new Error("must not execute");
					},
					key: valid.key,
					envelope: valid.envelope,
				}),
			/unavailable/,
		);
	} finally {
		f.close();
	}
});

test("restart preserves a committed identity and duplicate remains constrained", async () => {
	const f = fixture({ committed: true });
	try {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			const context = consumeOperationalWritableCoordinatorContext(
				await loadOperationalWritableCoordinatorContextFixture(f.openInput()),
			);
			assert.equal(context.status().journalEntriesObserved, 1);
			assertClosed(context.status());
			context.close();
			if (attempt === 0) {
				const crashed = spawnSync(
					process.execPath,
					[
						"tests/helpers/run-operational-writable-context-crash.mjs",
						Buffer.from(JSON.stringify(f.serializableInput)).toString(
							"base64url",
						),
					],
					{ cwd: process.cwd(), encoding: "utf8" },
				);
				assert.equal(crashed.status, 0, crashed.stderr);
			}
		}
		const db = new DatabaseSync(f.spoolPath);
		try {
			db.exec("PRAGMA foreign_keys=ON; BEGIN IMMEDIATE");
			assert.throws(
				() =>
					db
						.prepare(
							"INSERT INTO intake_spool_intents SELECT 'intent-copy',installation,tenant,generation,kind,policy,delivery,digest,key_id,epoch_id,nonce,ciphertext,tag,created_at,state FROM intake_spool_intents WHERE id='intent-committed'",
						)
						.run(),
				/UNIQUE constraint failed/,
			);
			db.exec("ROLLBACK");
		} finally {
			if (db.isTransaction) db.exec("ROLLBACK");
			db.close();
		}
	} finally {
		f.close();
	}
});

test("mode, canonical anchor and key drift fail before a context escapes", async () => {
	for (const mutate of [
		(f) => chmodSync(f.spoolPath, 0o640),
		(f) => {
			chmodSync(f.anchorPath, 0o600);
			writeFileSync(f.anchorPath, readFileSync(f.anchorPath).subarray(0, -1));
		},
		(f) => {
			const path = join(f.credentialDirectory, f.names.payload);
			chmodSync(path, 0o600);
			writeFileSync(path, Buffer.alloc(32, 99));
		},
	]) {
		const f = fixture();
		try {
			mutate(f);
			await assert.rejects(
				loadOperationalWritableCoordinatorContextFixture(f.openInput()),
				/unavailable/,
			);
		} finally {
			f.close();
		}
	}
});

test("credential and spool inode replacement latch uncertainty after opening", async () => {
	for (const target of ["credential", "spool"]) {
		const f = fixture();
		let context;
		try {
			context = consumeOperationalWritableCoordinatorContext(
				await loadOperationalWritableCoordinatorContextFixture(f.openInput()),
			);
			const path =
				target === "credential"
					? join(f.credentialDirectory, f.names.reference)
					: f.spoolPath;
			renameSync(path, `${path}.old`);
			writeFileSync(path, readFileSync(`${path}.old`), {
				mode: target === "credential" ? 0o400 : 0o600,
			});
			chmodSync(path, target === "credential" ? 0o400 : 0o600);
			const state = context.status();
			assert.equal(state.uncertain, true);
			assert.equal(state.writableSpoolPinned, false);
			assertClosed(state);
		} finally {
			context?.close();
			f.close();
		}
	}
});

test("pinned descriptor rejects a pathname swap before SQLite opens", async () => {
	const f = fixture();
	try {
		const input = f.openInput();
		renameSync(f.spoolPath, `${f.spoolPath}.old`);
		writeFileSync(f.spoolPath, readFileSync(`${f.spoolPath}.old`), {
			mode: 0o600,
		});
		chmodSync(f.spoolPath, 0o600);
		await assert.rejects(
			loadOperationalWritableCoordinatorContextFixture(input),
			/unavailable/,
		);
	} finally {
		f.close();
	}
});

test("short validation releases the writer barrier and does not touch a foreign transaction", async () => {
	const f = fixture();
	let context;
	const concurrent = new DatabaseSync(f.spoolPath);
	try {
		concurrent.exec("PRAGMA busy_timeout=0");
		context = consumeOperationalWritableCoordinatorContext(
			await loadOperationalWritableCoordinatorContextFixture(f.openInput()),
		);
		// The validation transaction is complete before the capability escapes.
		concurrent.exec("BEGIN IMMEDIATE");
		assert.equal(concurrent.isTransaction, true);
		concurrent.exec("CREATE TABLE foreign_transaction_marker(value INTEGER)");
		const closed = context.close();
		assert.equal(closed.sqliteWriteBarrierHeld, false);
		assert.equal(closed.journalAuthenticatedUnderCurrentWriteBarrier, false);
		// Closing the coordinator must not roll back a transaction owned by a
		// different connection.
		assert.equal(concurrent.isTransaction, true);
		concurrent.exec("ROLLBACK");
	} finally {
		if (concurrent.isTransaction) concurrent.exec("ROLLBACK");
		concurrent.close();
		context?.close();
		f.close();
	}
});

test("equal integrity, payload or reference keys fail closed", async () => {
	for (const sameKeys of [
		"integrity-payload",
		"integrity-reference",
		"payload-reference",
	]) {
		const f = fixture({ sameKeys });
		try {
			await assert.rejects(
				loadOperationalWritableCoordinatorContextFixture(f.openInput()),
				/unavailable/,
			);
		} finally {
			f.close();
		}
	}
});

test("candidate unit owns no network, main database, SES, SQS or install target", () => {
	const source = readFileSync(
		"infra/aws/candidates/paired/posta-intake-coordinator.service",
		"utf8",
	);
	assert.match(source, /User=posta-intake-coordinator/);
	assert.match(source, /PrivateNetwork=yes/);
	assert.match(source, /RestrictAddressFamilies=AF_UNIX/);
	assert.match(source, /ReadWritePaths=\/var\/lib\/posta-intake-coordinator/);
	assert.match(source, /InaccessiblePaths=.*\/opt\/posta\/data/);
	assert.match(source, /NoNewPrivileges=yes/);
	assert.match(
		source,
		/ExecStart=\/usr\/bin\/python3 -I -B \/opt\/posta\/libexec\/posta-intake-coordinator-openat\.py/,
	);
	assert.match(
		source,
		/LoadCredential=posta-intake-coordinator-release-selection:/,
	);
	for (const name of [
		"NODE_OPTIONS",
		"NODE_PATH",
		"LD_PRELOAD",
		"LD_LIBRARY_PATH",
		"PYTHONPATH",
		"PYTHONHOME",
		"HOME",
	])
		assert.match(source, new RegExp(`UnsetEnvironment=.*${name}`));
	assert.doesNotMatch(source, /\/opt\/posta\/current/);
	assert.doesNotMatch(source, /^\[Install\]$/m);
	assert.doesNotMatch(
		source,
		/SEND_ENABLED=|TEST_SEND_ENABLED=|AmazonSES|AmazonSQS/,
	);
	const opener = readFileSync(
		"scripts/posta_intake_coordinator_openat.py",
		"utf8",
	);
	assert.match(opener, /dir_fd=directory_fd/);
	assert.match(opener, /os\.O_NOFOLLOW/);
	assert.match(opener, /FD_SPOOL = 3/);
	assert.match(opener, /FD_NODE = 19/);
	assert.match(opener, /FD_BUNDLE = 20/);
	assert.match(opener, /FD_LOADER = 21/);
	assert.match(opener, /FD_BOOTSTRAP = 22/);
	assert.match(opener, /--no-addons/);
	assert.match(opener, /--permission/);
	assert.match(opener, /POSTA_INTAKE_SPOOL_FD/);
	assert.doesNotMatch(opener, /sys\.argv\[[12]\]/);
	assert.match(opener, /release-manifest\.json/);
	assert.match(opener, /sha256-\{parsed\.get\('manifestSha256'/);
	const engine = readFileSync(
		"server/intake/operational-writable-coordinator-context-engine.mjs",
		"utf8",
	);
	assert.match(engine, /`\/proc\/self\/fd\/\$\{spoolFd\}`/);
	assert.doesNotMatch(engine, /new DatabaseSync\(config\.spoolPath/);
});
