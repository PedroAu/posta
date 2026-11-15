import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import {
	administrativeWitnessAdminCommandBytes,
	administrativeWitnessAdminReceiptBytes,
	administrativeWitnessObservationBytes,
	administrativeWitnessResolutionEvidenceBytes,
} from "../server/intake/administrative-witness-admin-command.mjs";
import {
	administrativeWitnessAdminLedgerDeleteTrigger,
	administrativeWitnessAdminLedgerSchema,
	administrativeWitnessAdminLedgerTable,
	administrativeWitnessAdminLedgerUpdateTrigger,
	administrativeWitnessAdminStateSchema,
	administrativeWitnessAdminStateTable,
	createExperimentalAdministrativeWitnessAdminSqlite,
	verifyAdministrativeWitnessAdminSqliteSchema,
} from "../server/intake/experimental-administrative-witness-admin-sqlite.mjs";
import {
	fixtureAdministrativeWitness,
	requestAdministrativeWitness,
} from "./fixtures/administrative-witness.mjs";

const previousNodeEnv = process.env.NODE_ENV;
const previousFunctionName = process.env.AWS_LAMBDA_FUNCTION_NAME;
const previousRuntimeApi = process.env.AWS_LAMBDA_RUNTIME_API;
const previousTaskRoot = process.env.LAMBDA_TASK_ROOT;
const adminKeys = generateKeyPairSync("ed25519");
const observerKeys = generateKeyPairSync("ed25519");
const witnessKeys = generateKeyPairSync("ed25519");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const adminKeyId = digest(
	adminKeys.publicKey.export({ type: "spki", format: "der" }),
);
const observerKeyId = digest(
	observerKeys.publicKey.export({ type: "spki", format: "der" }),
);
const issuedAt = "2026-11-14T12:00:00.000Z";
const expiresAt = "2026-11-14T12:05:00.000Z";
const clock = Date.parse("2026-11-14T12:01:00.000Z");
const identity = {
	authorityDomainId: "cloudflare-rhcursos",
	objectId: "posta-main-object",
	witnessId: "posta-main-witness",
	adminKeyId,
	observerKeyId,
};

before(() => {
	process.env.NODE_ENV = "test";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
	delete process.env.AWS_LAMBDA_RUNTIME_API;
	delete process.env.LAMBDA_TASK_ROOT;
});

after(() => {
	setEnvironment("NODE_ENV", previousNodeEnv);
	setEnvironment("AWS_LAMBDA_FUNCTION_NAME", previousFunctionName);
	setEnvironment("AWS_LAMBDA_RUNTIME_API", previousRuntimeApi);
	setEnvironment("LAMBDA_TASK_ROOT", previousTaskRoot);
});

function setEnvironment(name, value) {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

class SqliteStorage {
	constructor() {
		this.db = new DatabaseSync(":memory:");
		this.commits = 0;
		this.failCommit = false;
		this.failInsert = false;
		this.failCas = false;
		this.ledgerTransform = null;
		this.beforeTransaction = null;
		this.queries = [];
		this.cumulativeRowsWritten = false;
		this.rowsWrittenTotal = 0;
		this.inflateNextWrite = 0;
		this.sql = { exec: (query, ...bindings) => this.exec(query, bindings) };
	}

	transactionSync(callback) {
		const writtenBefore = this.rowsWrittenTotal;
		this.db.exec("BEGIN IMMEDIATE");
		try {
			this.beforeTransaction?.();
			const value = callback();
			assert.equal(typeof value?.then, "undefined");
			if (this.failCommit) throw new Error("synthetic commit failure");
			this.db.exec("COMMIT");
			this.commits += 1;
			return value;
		} catch (error) {
			this.db.exec("ROLLBACK");
			this.rowsWrittenTotal = writtenBefore;
			throw error;
		}
	}

	exec(query, bindings) {
		this.queries.push({ query, bindings });
		if (
			this.failInsert &&
			query.startsWith(`INSERT INTO ${administrativeWitnessAdminLedgerTable}`)
		) {
			return {
				toArray: () => [],
				rowsWritten: this.cumulativeRowsWritten ? this.rowsWrittenTotal : 0,
			};
		}
		if (
			this.failCas &&
			query.startsWith(`UPDATE ${administrativeWitnessAdminStateTable}`)
		) {
			return {
				toArray: () => [],
				rowsWritten: this.cumulativeRowsWritten ? this.rowsWrittenTotal : 0,
			};
		}
		if (/^\s*SELECT\b/i.test(query)) {
			let values = this.db
				.prepare(query)
				.all(...bindings)
				.map((row) => ({ ...row }));
			if (
				this.ledgerTransform &&
				query.startsWith("SELECT witness_version") &&
				query.includes("ORDER BY length(witness_version)")
			) {
				values = this.ledgerTransform(values, bindings);
			}
			return {
				toArray: () => values,
				rowsWritten: this.cumulativeRowsWritten ? this.rowsWrittenTotal : 0,
			};
		}
		if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(query)) {
			if (/\bRETURNING\b/i.test(query)) {
				const values = this.db
					.prepare(query)
					.all(...bindings)
					.map((row) => ({ ...row }));
				const inflated =
					this.inflateNextWrite > 0 && values.length > 0
						? [
								...values,
								...Array.from({ length: this.inflateNextWrite }, () => ({
									...values[0],
								})),
							]
						: values;
				this.rowsWrittenTotal += values.length + this.inflateNextWrite;
				this.inflateNextWrite = 0;
				return {
					toArray: () => inflated,
					rowsWritten: this.cumulativeRowsWritten
						? this.rowsWrittenTotal
						: values.length,
				};
			}
			const result = this.db.prepare(query).run(...bindings);
			const changes = Number(result.changes);
			this.rowsWrittenTotal += changes + this.inflateNextWrite;
			this.inflateNextWrite = 0;
			return {
				toArray: () => [],
				rowsWritten: this.cumulativeRowsWritten
					? this.rowsWrittenTotal
					: changes,
			};
		}
		this.db.exec(query);
		if (this.cumulativeRowsWritten) this.rowsWrittenTotal += 1;
		return {
			toArray: () => [],
			rowsWritten: this.cumulativeRowsWritten ? this.rowsWrittenTotal : 0,
		};
	}

	all(query, ...bindings) {
		return this.db
			.prepare(query)
			.all(...bindings)
			.map((row) => ({ ...row }));
	}

	close() {
		this.db.close();
	}
}

function nonce(byte) {
	return Buffer.alloc(32, byte).toString("base64url");
}

function evidence(plan, winner = "PENDING") {
	const selected = winner === "PENDING" ? plan.pending : plan.barrier;
	const value = {
		format: 1,
		authorityDomainId: identity.authorityDomainId,
		objectId: identity.objectId,
		witnessId: identity.witnessId,
		observerKeyId,
		operationId: plan.operationId,
		kind: plan.kind,
		winner,
		rootVersion: selected.rootVersion,
		bindingDigest: selected.bindingDigest ?? selected.digest,
		observationDigest: "d".repeat(64),
		observedAt: issuedAt,
	};
	return {
		evidence: value,
		signature: sign(
			null,
			administrativeWitnessResolutionEvidenceBytes(value),
			observerKeys.privateKey,
		).toString("base64url"),
	};
}

function command(
	action,
	{
		plan = null,
		request = null,
		expectedHead = null,
		resolutionEvidence = null,
		nonceByte = 1,
	} = {},
) {
	return {
		format: 2,
		...identity,
		action,
		nonce: nonce(nonceByte),
		issuedAt,
		expiresAt,
		expectedHead,
		plan,
		request,
		resolutionEvidence,
	};
}

function envelope(value) {
	return {
		command: value,
		signature: sign(
			null,
			administrativeWitnessAdminCommandBytes(value),
			adminKeys.privateKey,
		).toString("base64url"),
	};
}

function rawIdentity(value) {
	return {
		installationId: value.installationId,
		generationId: value.generationId,
		epochId: value.epochId,
		rootVersion: value.rootVersion,
		digest: value.bindingDigest ?? value.digest,
		table: value.table,
		storeId: value.subjectId ?? value.storeId,
	};
}

function nextPlan(previous) {
	const prior = rawIdentity(previous);
	const binding = (version, generationId, epochId, fill) => ({
		...prior,
		rootVersion: version,
		generationId,
		epochId,
		digest: fill.repeat(64),
	});
	const summary = {
		kind: "main",
		previous: prior,
		pending: binding(
			(BigInt(prior.rootVersion) + 1n).toString(),
			"g4",
			"e4",
			"4",
		),
		barrier: binding(
			(BigInt(prior.rootVersion) + 1n).toString(),
			"g5",
			"e5",
			"5",
		),
	};
	return {
		format: 1,
		operationId: digest(
			Buffer.from(
				JSON.stringify(["posta/two-domain-root-transition/v1", summary]),
			),
		),
		...summary,
		clean: false,
		admission: false,
		ack: false,
		send: false,
	};
}

function adapter(storage, overrides = {}) {
	return createExperimentalAdministrativeWitnessAdminSqlite({
		storage,
		adminPublicKey: adminKeys.publicKey,
		observerPublicKey: observerKeys.publicKey,
		witnessPublicKey: witnessKeys.publicKey,
		expectedAuthorityDomainId: identity.authorityDomainId,
		expectedObjectId: identity.objectId,
		expectedWitnessId: identity.witnessId,
		expectedAdminKeyId: adminKeyId,
		expectedObserverKeyId: observerKeyId,
		maxValidityMs: 300_000,
		now: () => clock,
		signReceipt: (bytes) =>
			sign(null, bytes, witnessKeys.privateKey).toString("base64url"),
		signObservation: (bytes) =>
			sign(null, bytes, witnessKeys.privateKey).toString("base64url"),
		...overrides,
	});
}

async function genesis(storage, plan, overrides = {}) {
	return mutateAndConfirm(
		adapter(storage, overrides),
		envelope(command("genesis", { plan })),
	);
}

async function mutateAndConfirm(service, request) {
	const mutation = await service.execute(request);
	assert.equal(mutation.replay, false);
	const confirmation = await service.execute(request);
	assert.equal(confirmation.replay, true);
	assert.deepEqual(confirmation.receipt, mutation.receipt);
	return mutation;
}

async function completeCeremony(storage, plan) {
	const service = adapter(storage);
	const genesisEnvelope = envelope(command("genesis", { plan }));
	const created = await mutateAndConfirm(service, genesisEnvelope);
	const reserved = await mutateAndConfirm(
		service,
		envelope(
			command("reserve", {
				request: requestAdministrativeWitness(plan, "reserve", {
					minimumWitnessVersion: "1",
				}),
				expectedHead: created.receipt.head,
				nonceByte: 2,
			}),
		),
	);
	const resolved = await mutateAndConfirm(
		service,
		envelope(
			command("resolve", {
				request: requestAdministrativeWitness(plan, "resolve", {
					minimumWitnessVersion: "2",
				}),
				expectedHead: reserved.receipt.head,
				resolutionEvidence: evidence(plan),
				nonceByte: 3,
			}),
		),
	);
	await mutateAndConfirm(
		service,
		envelope(
			command("rotate", {
				plan: nextPlan(plan.pending),
				expectedHead: resolved.receipt.head,
				nonceByte: 4,
			}),
		),
	);
	return { service, genesisEnvelope };
}

test("genesis atomically creates the exact v2 schema, state and immutable ledger", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	let signedAfterCommit = false;
	const result = await genesis(storage, plan, {
		signReceipt(bytes) {
			signedAfterCommit ||= storage.commits === 1;
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	assert.equal(signedAfterCommit, true);
	assert.equal(verifyAdministrativeWitnessAdminSqliteSchema(storage), true);
	assert.equal(
		verify(
			null,
			administrativeWitnessAdminReceiptBytes(result.receipt),
			witnessKeys.publicKey,
			Buffer.from(result.signature, "base64url"),
		),
		true,
	);
	assert.deepEqual(
		{
			production: result.production,
			clean: result.clean,
			admission: result.admission,
			ack: result.ack,
			deletePermitted: result.deletePermitted,
			send: result.send,
		},
		{
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		},
	);
	assert.equal(
		storage.all(
			`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
		)[0].count,
		1,
	);
	assert.throws(
		() =>
			storage.db.exec(
				`UPDATE ${administrativeWitnessAdminLedgerTable} SET operation_id = operation_id`,
			),
		/immutable witness ledger/,
	);
	assert.throws(
		() =>
			storage.db.exec(`DELETE FROM ${administrativeWitnessAdminLedgerTable}`),
		/immutable witness ledger/,
	);
});

test("exact writes ignore physical Workerd row counts and require one logical RETURNING row", async (t) => {
	const storage = new SqliteStorage();
	storage.cumulativeRowsWritten = true;
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	const request = envelope(command("genesis", { plan }));
	const created = await adapter(storage).execute(request);
	assert.equal(created.replay, false);
	assert.equal(storage.rowsWrittenTotal > 2, true);
	const confirmed = await adapter(storage).execute(request);
	assert.equal(confirmed.replay, true);
	assert.deepEqual(
		storage.all(
			`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
		)[0],
		{ pending_command_digest: null, pending_nonce: null },
	);
});

test("logical writes reject absent or multiple RETURNING rows", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	const request = envelope(command("genesis", { plan }));
	for (const mode of ["missing", "multiple"]) {
		const storage = new SqliteStorage();
		storage.cumulativeRowsWritten = true;
		if (mode === "missing") storage.failInsert = true;
		else storage.inflateNextWrite = 1;
		t.after(() => storage.close());
		await assert.rejects(adapter(storage).execute(request), /unavailable/);
		assert.equal(
			storage.all(
				"SELECT COUNT(*) AS count FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
			)[0].count,
			0,
		);
	}
});

test("reserve, resolve and rotate advance the singleton and append ledger versions", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	const service = adapter(storage);
	const created = await mutateAndConfirm(
		service,
		envelope(command("genesis", { plan })),
	);
	const reserved = await mutateAndConfirm(
		service,
		envelope(
			command("reserve", {
				request: requestAdministrativeWitness(plan, "reserve", {
					minimumWitnessVersion: "1",
				}),
				expectedHead: created.receipt.head,
				nonceByte: 2,
			}),
		),
	);
	const resolved = await mutateAndConfirm(
		service,
		envelope(
			command("resolve", {
				request: requestAdministrativeWitness(plan, "resolve", {
					minimumWitnessVersion: "2",
				}),
				expectedHead: reserved.receipt.head,
				resolutionEvidence: evidence(plan),
				nonceByte: 3,
			}),
		),
	);
	const rotated = await mutateAndConfirm(
		service,
		envelope(
			command("rotate", {
				plan: nextPlan(plan.pending),
				expectedHead: resolved.receipt.head,
				nonceByte: 4,
			}),
		),
	);
	assert.deepEqual(
		storage
			.all(
				`SELECT witness_version FROM ${administrativeWitnessAdminLedgerTable} ORDER BY CAST(witness_version AS INTEGER)`,
			)
			.map((row) => row.witness_version),
		["1", "2", "3", "4"],
	);
	assert.equal(rotated.receipt.head.witnessVersion, "4");
	assert.equal(storage.commits, 8);
});

test("observe shares the v2 ledger, is challenge-bound and never acknowledges pending admin", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	const service = adapter(storage);
	const genesisEnvelope = envelope(command("genesis", { plan }));
	const created = await service.execute(genesisEnvelope);
	const reserveEnvelope = envelope(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 2,
		}),
	);
	await assert.rejects(
		service.observe(
			requestAdministrativeWitness(plan, "observe", {
				minimumWitnessVersion: "1",
			}),
		),
		/unavailable/,
	);
	assert.equal(service.status().uncertain, true);
	await service.execute(genesisEnvelope);
	const reserved = await service.execute(reserveEnvelope);
	const pendingBefore = storage.all(
		`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
	)[0];
	await assert.rejects(
		service.observe(
			requestAdministrativeWitness(plan, "observe", {
				minimumWitnessVersion: "2",
			}),
		),
		/unavailable/,
	);
	assert.deepEqual(
		storage.all(
			`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
		)[0],
		pendingBefore,
	);
	assert.equal(service.status().uncertain, true);
	await service.execute(reserveEnvelope);
	const request = requestAdministrativeWitness(plan, "observe", {
		minimumWitnessVersion: "2",
	});
	const observed = await service.observe(request);
	assert.equal(observed.observation.challenge, request.challenge);
	assert.equal(observed.observation.request, "observe");
	assert.equal(
		observed.observation.head.witnessVersion,
		reserved.receipt.head.witnessVersion,
	);
	assert.equal(
		verify(
			null,
			administrativeWitnessObservationBytes(observed.observation),
			witnessKeys.publicKey,
			Buffer.from(observed.signature, "base64url"),
		),
		true,
	);
	assert.equal(service.status().uncertain, false);
	assert.deepEqual(
		{
			production: observed.production,
			clean: observed.clean,
			admission: observed.admission,
			ack: observed.ack,
			deletePermitted: observed.deletePermitted,
			send: observed.send,
		},
		{
			production: false,
			clean: false,
			admission: false,
			ack: false,
			deletePermitted: false,
			send: false,
		},
	);
	assert.deepEqual(
		storage.all(
			`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
		)[0],
		{ pending_command_digest: null, pending_nonce: null },
	);
});

test("observe refuses ledger drift, concurrent use and closure without signing success", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	let release;
	const held = new Promise((resolve) => {
		release = resolve;
	});
	let observationSignatures = 0;
	const service = adapter(storage, {
		async signObservation(bytes) {
			observationSignatures += 1;
			await held;
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	const created = await mutateAndConfirm(
		service,
		envelope(command("genesis", { plan })),
	);
	const reserveEnvelope = envelope(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 2,
		}),
	);
	await mutateAndConfirm(service, reserveEnvelope);
	const request = requestAdministrativeWitness(plan, "observe", {
		minimumWitnessVersion: "2",
	});
	const active = service.observe(request);
	await new Promise((resolve) => setImmediate(resolve));
	await assert.rejects(service.observe(request), /unavailable/);
	await assert.rejects(service.execute(reserveEnvelope), /unavailable/);
	release();
	await active;
	assert.equal(observationSignatures, 1);
	storage.ledgerTransform = (rows) => [
		{ ...rows[0], operation_id: "0".repeat(64) },
		...rows.slice(1),
	];
	await assert.rejects(service.observe(request), /unavailable/);
	assert.equal(observationSignatures, 1);
	service.close();
	await assert.rejects(service.observe(request), /unavailable/);
});

test("a cold start preserves the block until an expired exact replay", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	let attempts = 0;
	const service = adapter(storage, {
		signReceipt(bytes) {
			attempts += 1;
			if (attempts === 1) throw new Error("lost response");
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	const request = envelope(command("genesis", { plan }));
	await assert.rejects(service.execute(request), /unavailable/);
	assert.equal(storage.commits, 1);
	assert.equal(
		storage.all(
			`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
		)[0].count,
		1,
	);
	const committedHead = JSON.parse(
		storage.all(
			`SELECT head_json FROM ${administrativeWitnessAdminStateTable}`,
		)[0].head_json,
	);
	const reserveEnvelope = envelope(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: committedHead,
			nonceByte: 2,
		}),
	);
	storage.ledgerTransform = () => [];
	await assert.rejects(service.execute(request), /unavailable/);
	assert.equal(service.status().uncertain, true);
	storage.ledgerTransform = null;
	const coldStart = adapter(storage);
	assert.equal(coldStart.status().uncertain, true);
	await assert.rejects(coldStart.execute(reserveEnvelope), /unavailable/);
	const expiredRecovery = adapter(storage, {
		now: () => Date.parse(expiresAt) + 1,
	});
	const replay = await expiredRecovery.execute(request);
	assert.equal(replay.replay, true);
	assert.equal(expiredRecovery.status().uncertain, false);
	assert.equal(storage.commits, 2);
	assert.equal(
		storage.all(
			`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
		)[0].count,
		1,
	);

	const reserved = await mutateAndConfirm(coldStart, reserveEnvelope);
	assert.equal(reserved.receipt.head.witnessVersion, "2");
	const historical = await service.execute(request);
	assert.equal(historical.replay, true);
	assert.equal(historical.receipt.head.witnessVersion, "1");
});

test("an uncertain acknowledgement stays closed and a lost ack response is replayable", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	const genesisEnvelope = envelope(command("genesis", { plan }));

	const commitFailure = new SqliteStorage();
	t.after(() => commitFailure.close());
	const firstService = adapter(commitFailure);
	const created = await firstService.execute(genesisEnvelope);
	assert.equal(created.replay, false);
	commitFailure.failCommit = true;
	await assert.rejects(firstService.execute(genesisEnvelope), /unavailable/);
	commitFailure.failCommit = false;
	const stillPending = commitFailure.all(
		`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
	)[0];
	assert.equal(typeof stillPending.pending_command_digest, "string");
	assert.equal(typeof stillPending.pending_nonce, "string");
	await assert.rejects(
		adapter(commitFailure).execute(
			envelope(
				command("reserve", {
					request: requestAdministrativeWitness(plan, "reserve", {
						minimumWitnessVersion: "1",
					}),
					expectedHead: created.receipt.head,
					nonceByte: 2,
				}),
			),
		),
		/unavailable/,
	);
	const acknowledged = await adapter(commitFailure).execute(genesisEnvelope);
	assert.equal(acknowledged.replay, true);

	const lostResponse = new SqliteStorage();
	t.after(() => lostResponse.close());
	const mutation = await adapter(lostResponse).execute(genesisEnvelope);
	let lost = true;
	const ackService = adapter(lostResponse, {
		signReceipt(bytes) {
			if (lost) {
				lost = false;
				throw new Error("lost acknowledgement response");
			}
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	await assert.rejects(ackService.execute(genesisEnvelope), /unavailable/);
	assert.deepEqual(
		lostResponse.all(
			`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
		)[0],
		{ pending_command_digest: null, pending_nonce: null },
	);
	const historical = await ackService.execute(genesisEnvelope);
	assert.equal(historical.replay, true);
	assert.deepEqual(historical.receipt, mutation.receipt);
});

test("closing during mutation or acknowledgement signing latches uncertainty", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	const genesisEnvelope = envelope(command("genesis", { plan }));
	const heldSigner = () => {
		let release;
		let started;
		const startedPromise = new Promise((resolve) => {
			started = resolve;
		});
		const releasePromise = new Promise((resolve) => {
			release = resolve;
		});
		return {
			startedPromise,
			release,
			async signReceipt(bytes) {
				started();
				await releasePromise;
				return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
			},
		};
	};

	const mutationStorage = new SqliteStorage();
	t.after(() => mutationStorage.close());
	const mutationSigner = heldSigner();
	const mutationService = adapter(mutationStorage, {
		signReceipt: mutationSigner.signReceipt,
	});
	const mutation = mutationService.execute(genesisEnvelope);
	await mutationSigner.startedPromise;
	assert.equal(mutationService.close().uncertain, true);
	mutationSigner.release();
	await assert.rejects(mutation, /unavailable/);
	assert.equal(mutationService.status().uncertain, true);

	const acknowledgmentStorage = new SqliteStorage();
	t.after(() => acknowledgmentStorage.close());
	await adapter(acknowledgmentStorage).execute(genesisEnvelope);
	const acknowledgmentSigner = heldSigner();
	const acknowledgmentService = adapter(acknowledgmentStorage, {
		signReceipt: acknowledgmentSigner.signReceipt,
	});
	const acknowledgment = acknowledgmentService.execute(genesisEnvelope);
	await acknowledgmentSigner.startedPromise;
	assert.equal(acknowledgmentService.close().uncertain, true);
	acknowledgmentSigner.release();
	await assert.rejects(acknowledgment, /unavailable/);
	assert.equal(acknowledgmentService.status().uncertain, true);
	assert.deepEqual(
		acknowledgmentStorage.all(
			`SELECT pending_command_digest, pending_nonce FROM ${administrativeWitnessAdminStateTable}`,
		)[0],
		{ pending_command_digest: null, pending_nonce: null },
	);
});

test("an exact committed replay remains recoverable after command expiry", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	const genesisEnvelope = envelope(command("genesis", { plan }));
	const active = adapter(storage);
	const created = await mutateAndConfirm(active, genesisEnvelope);
	const reserved = await mutateAndConfirm(
		active,
		envelope(
			command("reserve", {
				request: requestAdministrativeWitness(plan, "reserve", {
					minimumWitnessVersion: "1",
				}),
				expectedHead: created.receipt.head,
				nonceByte: 2,
			}),
		),
	);
	const expired = adapter(storage, {
		now: () => Date.parse(expiresAt) + 1,
	});
	const replay = await expired.execute(genesisEnvelope);
	assert.equal(replay.replay, true);
	assert.deepEqual(replay.receipt, created.receipt);
	await assert.rejects(
		expired.execute(
			envelope(
				command("resolve", {
					request: requestAdministrativeWitness(plan, "resolve", {
						minimumWitnessVersion: "2",
					}),
					expectedHead: reserved.receipt.head,
					resolutionEvidence: evidence(plan),
					nonceByte: 3,
				}),
			),
		),
		/unavailable/,
	);
	assert.equal(
		storage.all(
			`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
		)[0].count,
		2,
	);
});

test("nonce conflicts fail closed and SQLite enforces digest uniqueness", async (t) => {
	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const { plan } = fixtureAdministrativeWitness();
	const service = adapter(storage);
	const created = await service.execute(envelope(command("genesis", { plan })));
	const nonceConflict = envelope(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 1,
		}),
	);
	await assert.rejects(service.execute(nonceConflict), /unavailable/);
	const existing = storage.all(
		`SELECT * FROM ${administrativeWitnessAdminLedgerTable}`,
	)[0];
	assert.throws(() =>
		storage.db
			.prepare(
				`INSERT INTO ${administrativeWitnessAdminLedgerTable}(witness_version, operation_id, nonce, command_digest, entry_json, receipt_json) VALUES (?, ?, ?, ?, ?, ?)`,
			)
			.run(
				"2",
				existing.operation_id,
				nonce(8),
				existing.command_digest,
				existing.entry_json,
				existing.receipt_json,
			),
	);
	assert.equal(
		storage.all(
			`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
		)[0].count,
		1,
	);
});

test("a missing or altered current ledger head blocks the next command", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	for (const transform of [
		() => [],
		(rows) => [{ ...rows[0], operation_id: "0".repeat(64) }],
	]) {
		const storage = new SqliteStorage();
		t.after(() => storage.close());
		const created = await genesis(storage, plan);
		storage.ledgerTransform = transform;
		let signatures = 0;
		await assert.rejects(
			adapter(storage, {
				signReceipt() {
					signatures += 1;
					return "x";
				},
			}).execute(
				envelope(
					command("reserve", {
						request: requestAdministrativeWitness(plan, "reserve", {
							minimumWitnessVersion: "1",
						}),
						expectedHead: created.receipt.head,
						nonceByte: 2,
					}),
				),
			),
			/unavailable/,
		);
		assert.equal(signatures, 0);
		assert.equal(
			storage.all(
				`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
			)[0].count,
			1,
		);
	}
});

test("the complete ledger rejects a missing, relinked or extra intermediate row", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	const transforms = [
		(rows) => rows.filter((_, index) => index !== 1),
		(rows) => {
			const changed = [...rows];
			const entry = JSON.parse(changed[1].entry_json);
			entry.previousLedgerDigest = "f".repeat(64);
			changed[1] = { ...changed[1], entry_json: JSON.stringify(entry) };
			return changed;
		},
		(rows) => [...rows, { ...rows.at(-1), witness_version: "5" }],
	];
	for (const transform of transforms) {
		const storage = new SqliteStorage();
		t.after(() => storage.close());
		const { service, genesisEnvelope } = await completeCeremony(storage, plan);
		storage.ledgerTransform = transform;
		await assert.rejects(service.execute(genesisEnvelope), /unavailable/);
		assert.equal(
			storage.all(
				`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
			)[0].count,
			4,
		);
		assert.equal(
			storage.queries.some(({ query }) =>
				query.includes("ORDER BY length(witness_version), witness_version"),
			),
			true,
		);
	}
});

test("decimal witness versions sort safely beyond signed SQLite integers", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const values = db
			.prepare(`WITH versions(value) AS (VALUES
			  ('18446744073709551615'),
			  ('9223372036854775808'),
			  ('10'),
			  ('9223372036854775807'),
			  ('9')
			) SELECT value FROM versions ORDER BY length(value), value`)
			.all()
			.map((row) => row.value);
		assert.deepEqual(values, [
			"9",
			"10",
			"9223372036854775807",
			"9223372036854775808",
			"18446744073709551615",
		]);
	} finally {
		db.close();
	}
});

test("insert, CAS and commit failures roll back and never sign success", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	for (const failure of ["failInsert", "failCommit"]) {
		const storage = new SqliteStorage();
		t.after(() => storage.close());
		storage[failure] = true;
		let signatures = 0;
		await assert.rejects(
			genesis(storage, plan, {
				signReceipt() {
					signatures += 1;
					return "x";
				},
			}),
			/unavailable/,
		);
		assert.equal(signatures, 0);
		assert.deepEqual(
			storage.all(
				"SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
			),
			[],
		);
	}

	const storage = new SqliteStorage();
	t.after(() => storage.close());
	const created = await genesis(storage, plan);
	storage.failCas = true;
	let signatures = 0;
	const reserveEnvelope = envelope(
		command("reserve", {
			request: requestAdministrativeWitness(plan, "reserve", {
				minimumWitnessVersion: "1",
			}),
			expectedHead: created.receipt.head,
			nonceByte: 2,
		}),
	);
	const service = adapter(storage, {
		signReceipt(bytes) {
			signatures += 1;
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	await assert.rejects(service.execute(reserveEnvelope), /unavailable/);
	assert.equal(signatures, 0);
	assert.equal(
		storage.all(
			`SELECT COUNT(*) AS count FROM ${administrativeWitnessAdminLedgerTable}`,
		)[0].count,
		1,
	);
	storage.failCas = false;
	const recovered = await service.execute(
		envelope(
			command("reserve", {
				request: requestAdministrativeWitness(plan, "reserve", {
					minimumWitnessVersion: "1",
				}),
				expectedHead: created.receipt.head,
				nonceByte: 7,
			}),
		),
	);
	assert.equal(recovered.replay, false);
	assert.equal(recovered.receipt.head.witnessVersion, "2");
	assert.equal(signatures, 1);
});

test("v1, partial, drifted and extended catalogs are refused without repair DDL", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	const setups = [
		(db) =>
			db.exec(
				"CREATE TABLE posta_administrative_witness_state(state_json TEXT)",
			),
		(db) => db.exec(administrativeWitnessAdminStateSchema),
		(db) =>
			db.exec(
				administrativeWitnessAdminStateSchema.replace(
					"head_json TEXT NOT NULL",
					"head_json TEXT",
				),
			),
		(db) => {
			db.exec(administrativeWitnessAdminStateSchema);
			db.exec(administrativeWitnessAdminLedgerSchema);
			db.exec(administrativeWitnessAdminLedgerUpdateTrigger);
			db.exec(administrativeWitnessAdminLedgerDeleteTrigger);
		},
		(db) => db.exec("CREATE TABLE unexpected_extra(value TEXT) STRICT"),
	];
	for (const setup of setups) {
		const storage = new SqliteStorage();
		t.after(() => storage.close());
		setup(storage.db);
		const before = storage.all(
			"SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
		);
		await assert.rejects(genesis(storage, plan), /unavailable/);
		assert.deepEqual(
			storage.all(
				"SELECT type, name, tbl_name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
			),
			before,
		);
	}

	const storage = new SqliteStorage();
	t.after(() => storage.close());
	await genesis(storage, plan);
	storage.db.exec("CREATE TABLE unexpected_extra(value TEXT NOT NULL) STRICT");
	await assert.rejects(
		adapter(storage).execute(
			envelope(
				command("reserve", {
					request: requestAdministrativeWitness(plan, "reserve", {
						minimumWitnessVersion: "1",
					}),
					expectedHead: JSON.parse(
						storage.all(
							`SELECT head_json FROM ${administrativeWitnessAdminStateTable}`,
						)[0].head_json,
					),
					nonceByte: 2,
				}),
			),
		),
		/unavailable/,
	);
});

test("laboratory mode is revalidated after now, transaction and signing callbacks", async (t) => {
	const { plan } = fixtureAdministrativeWitness();
	const genesisEnvelope = envelope(command("genesis", { plan }));

	const afterNow = new SqliteStorage();
	t.after(() => afterNow.close());
	const nowService = adapter(afterNow, {
		now() {
			process.env.NODE_ENV = "production";
			return clock;
		},
	});
	await assert.rejects(nowService.execute(genesisEnvelope), /unavailable/);
	assert.equal(afterNow.commits, 0);
	process.env.NODE_ENV = "test";

	const beforeTransaction = new SqliteStorage();
	t.after(() => beforeTransaction.close());
	beforeTransaction.beforeTransaction = () => {
		process.env.NODE_ENV = "production";
	};
	await assert.rejects(
		adapter(beforeTransaction).execute(genesisEnvelope),
		/unavailable/,
	);
	assert.equal(beforeTransaction.commits, 0);
	process.env.NODE_ENV = "test";

	const afterSigning = new SqliteStorage();
	t.after(() => afterSigning.close());
	let first = true;
	const signingService = adapter(afterSigning, {
		signReceipt(bytes) {
			if (first) {
				first = false;
				process.env.NODE_ENV = "production";
			}
			return sign(null, bytes, witnessKeys.privateKey).toString("base64url");
		},
	});
	await assert.rejects(signingService.execute(genesisEnvelope), /unavailable/);
	assert.equal(afterSigning.commits, 1);
	process.env.NODE_ENV = "test";
	const replay = await signingService.execute(genesisEnvelope);
	assert.equal(replay.replay, true);
});

test("adapter refuses production and every Lambda marker before storage access", () => {
	const storage = new SqliteStorage();
	try {
		for (const [name, value] of [
			["NODE_ENV", "production"],
			["AWS_LAMBDA_FUNCTION_NAME", "posta"],
			["AWS_LAMBDA_RUNTIME_API", "127.0.0.1:9001"],
			["LAMBDA_TASK_ROOT", "/var/task"],
		]) {
			process.env.NODE_ENV = "test";
			delete process.env.AWS_LAMBDA_FUNCTION_NAME;
			delete process.env.AWS_LAMBDA_RUNTIME_API;
			delete process.env.LAMBDA_TASK_ROOT;
			process.env[name] = value;
			assert.throws(() => adapter(storage), /unavailable/);
			assert.equal(storage.commits, 0);
		}
	} finally {
		process.env.NODE_ENV = "test";
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		delete process.env.AWS_LAMBDA_RUNTIME_API;
		delete process.env.LAMBDA_TASK_ROOT;
		storage.close();
	}
});
