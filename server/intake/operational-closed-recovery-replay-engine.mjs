// Closed, copy-only recovery replay. This engine opens only a freshly claimed
// private workspace and archived credentials. It has no network, provider,
// authority, queue, ACK, deletion, admission, promotion or send capability.
import { verify, X509Certificate } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { inspectOfflineBootstrapSnapshot } from "../operational-preflight.mjs";
import { InvalidSnsMessageError, snsStringToSign } from "../ses-events.mjs";
import { verifyOperationalReceiptOrderSchema } from "./operational-receipt-order-verify.mjs";
import { inspectProtectedRecoveryReplayInputs } from "./operational-recovery-replay-inputs-engine.mjs";
import {
	assertOperationalRecoveryReplayV2CopiesPinned,
	finalizeOperationalRecoveryReplayV2,
	isOperationalRecoveryReplayV2Workspace,
	openOperationalRecoveryReplayV2Copies,
	sealOperationalRecoveryReplayV2Report,
} from "./operational-recovery-replay-v2-engine.mjs";
import {
	assertProtectedRecoveryReplayCopiesPinned as assertProtectedRecoveryReplayCopiesPinnedV1,
	finalizeProtectedRecoveryReplay as finalizeProtectedRecoveryReplayV1,
	openProtectedRecoveryReplayCopies as openProtectedRecoveryReplayCopiesV1,
	sealProtectedRecoveryReplayReport as sealProtectedRecoveryReplayReportV1,
} from "./operational-recovery-workspace-engine.mjs";
import { createUnsubscribeReplay } from "./replay.mjs";
import { createSnsReplay } from "./sns-replay.mjs";
import { createSpoolStore } from "./spool-store.mjs";

const unavailable = () =>
	new Error("operational closed recovery replay unavailable");
const BATCH_LIMIT = 100;
const fixtureInputs = new WeakMap();

function replayOperations(workspace) {
	return isOperationalRecoveryReplayV2Workspace(workspace)
		? Object.freeze({
				open: openOperationalRecoveryReplayV2Copies,
				assertPinned: assertOperationalRecoveryReplayV2CopiesPinned,
				sealReport: sealOperationalRecoveryReplayV2Report,
				finalize: finalizeOperationalRecoveryReplayV2,
			})
		: Object.freeze({
				open: openProtectedRecoveryReplayCopiesV1,
				assertPinned: assertProtectedRecoveryReplayCopiesPinnedV1,
				sealReport: sealProtectedRecoveryReplayReportV1,
				finalize: finalizeProtectedRecoveryReplayV1,
			});
}

export function prepareOperationalClosedRecoveryReplayInputsFixture(inputs) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!inputs ||
		typeof inputs !== "object"
	)
		throw unavailable();
	const capability = Object.freeze(Object.create(null));
	fixtureInputs.set(capability, inputs);
	return capability;
}

function resolveInputs(inputsSession) {
	try {
		return inspectProtectedRecoveryReplayInputs(inputsSession);
	} catch {
		if (
			process.env.NODE_ENV === "test" &&
			process.env.POSTA_TEST_SLICE === "1" &&
			fixtureInputs.has(inputsSession)
		)
			return fixtureInputs.get(inputsSession);
		throw unavailable();
	}
}

function sameIdentity(workspace, inputs) {
	return (
		workspace.identity.installationId === inputs.installationId &&
		workspace.identity.storeId === inputs.storeId &&
		workspace.identity.generationId === inputs.generationId &&
		workspace.identity.epochId === inputs.epochId &&
		workspace.identity.policyVersion === inputs.policyVersion &&
		workspace.sourceHashes.main === inputs.mainSha256 &&
		workspace.sourceHashes.spool === inputs.spoolSha256 &&
		workspace.sourceHashes.dirty === inputs.dirtySha256 &&
		workspace.inventoryManifestSha256 === inputs.inventoryManifestSha256 &&
		workspace.identity.bindingDigest === inputs.mainBindingDigest
	);
}

function assertDatabase(db) {
	db.exec(
		"PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL",
	);
	if (
		db.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete" ||
		db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1 ||
		db.prepare("PRAGMA synchronous").get()?.synchronous !== 2 ||
		db
			.prepare("PRAGMA database_list")
			.all()
			.some((row) => !["main", "temp"].includes(row.name))
	)
		throw unavailable();
	const integrity = db.prepare("PRAGMA integrity_check").all();
	if (
		integrity.length !== 1 ||
		Object.values(integrity[0])[0] !== "ok" ||
		db.prepare("PRAGMA foreign_key_check").get() !== undefined
	)
		throw unavailable();
}

function strictSignature(value) {
	if (
		typeof value !== "string" ||
		value.length > 1368 ||
		!/^[A-Za-z0-9+/]+={0,2}$/.test(value)
	)
		throw new InvalidSnsMessageError("invalid archived SNS signature");
	const bytes = Buffer.from(value, "base64");
	const canonical = bytes.toString("base64");
	if (
		bytes.length < 1 ||
		bytes.length > 1024 ||
		(value !== canonical && value !== canonical.replace(/=+$/, ""))
	)
		throw new InvalidSnsMessageError("invalid archived SNS signature");
	return bytes;
}

function createArchivedSnsVerifier(trust, replayStartedAt) {
	return async (message) => {
		if (
			!message ||
			typeof message !== "object" ||
			Array.isArray(message) ||
			message.Type !== "Notification" ||
			message.TopicArn !== trust.topicArn ||
			!["1", "2"].includes(message.SignatureVersion) ||
			typeof message.SigningCertURL !== "string"
		)
			throw new InvalidSnsMessageError("invalid archived SNS envelope");
		const timestamp = Date.parse(message.Timestamp);
		if (
			!Number.isFinite(timestamp) ||
			timestamp > replayStartedAt.getTime() + 300000
		)
			throw new InvalidSnsMessageError("invalid archived SNS timestamp");
		let pem;
		try {
			pem = trust.certificateFor(message.SigningCertURL);
		} catch {
			throw new Error("archived SNS certificate unavailable");
		}
		let certificate;
		try {
			certificate = new X509Certificate(pem);
		} catch {
			throw new InvalidSnsMessageError("invalid archived SNS certificate");
		}
		const validFrom = Date.parse(certificate.validFrom);
		const validTo = Date.parse(certificate.validTo);
		if (
			certificate.checkHost("sns.amazonaws.com", {
				partialWildcards: false,
				multiLabelWildcards: false,
			}) !== "sns.amazonaws.com" ||
			!Number.isFinite(validFrom) ||
			!Number.isFinite(validTo) ||
			timestamp < validFrom ||
			timestamp >= validTo
		)
			throw new InvalidSnsMessageError("invalid archived SNS certificate");
		if (
			!verify(
				message.SignatureVersion === "2" ? "RSA-SHA256" : "RSA-SHA1",
				Buffer.from(snsStringToSign(message)),
				certificate.publicKey,
				strictSignature(message.Signature),
			)
		)
			throw new InvalidSnsMessageError("invalid archived SNS signature");
	};
}

function localIdentityLock() {
	const held = new Set();
	return (identity, action) => {
		if (
			typeof identity !== "string" ||
			held.has(identity) ||
			typeof action !== "function"
		)
			throw unavailable();
		held.add(identity);
		try {
			return action();
		} finally {
			held.delete(identity);
		}
	};
}

function rowsInReceiptOrder(spool, identity) {
	spool.exec("BEGIN");
	try {
		verifyOperationalReceiptOrderSchema(spool);
		const foreign = spool
			.prepare(
				"SELECT 1 FROM intake_spool_intents WHERE installation<>? OR tenant<>? OR generation<>? OR policy<>? LIMIT 1",
			)
			.get(
				identity.installationId,
				identity.tenantId,
				identity.generationId,
				identity.policyVersion,
			);
		if (foreign) throw unavailable();
		const rows = spool
			.prepare(
				`SELECT i.id,i.kind,i.state,o.sequence
          FROM intake_candidate_receipt_order o
          JOIN intake_spool_intents i ON i.id=o.intent_id
          WHERE i.installation=? AND i.tenant=? AND i.state IN ('pending','applied')
          ORDER BY o.sequence LIMIT ?`,
			)
			.all(identity.installationId, identity.tenantId, BATCH_LIMIT + 1);
		spool.exec("ROLLBACK");
		if (
			rows.some(
				(row) =>
					typeof row.id !== "string" ||
					!row.id ||
					!["unsubscribe", "sns"].includes(row.kind) ||
					!["pending", "applied"].includes(row.state) ||
					!Number.isSafeInteger(row.sequence) ||
					row.sequence < 1,
			)
		)
			throw unavailable();
		return rows;
	} catch (error) {
		if (spool.isTransaction) {
			try {
				spool.exec("ROLLBACK");
			} catch {}
		}
		throw error;
	}
}

function closedReport({ workspace, inputs, startedAt, counters, blocker }) {
	return Object.freeze({
		version: 1,
		phase: blocker ? "COPY_REPLAY_BLOCKED" : "COPY_REPLAYED_CLOSED",
		installationId: workspace.identity.installationId,
		tenantId: inputs?.identity?.tenantId ?? null,
		generationId: workspace.identity.generationId,
		policyVersion: workspace.identity.policyVersion,
		startedAt: startedAt.toISOString(),
		finishedAt: new Date().toISOString(),
		batchLimit: BATCH_LIMIT,
		...counters,
		...(blocker ? { blocker } : {}),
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
	});
}

export async function runOperationalClosedRecoveryReplay({
	replayWorkspace,
	inputsSession,
	shouldStop = () => false,
}) {
	if (
		!replayWorkspace ||
		!inputsSession ||
		typeof shouldStop !== "function" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		!(
			(process.env.NODE_ENV === "production" &&
				!process.env.POSTA_TEST_SLICE) ||
			(process.env.NODE_ENV === "test" && process.env.POSTA_TEST_SLICE === "1")
		)
	)
		throw unavailable();
	const operations = replayOperations(replayWorkspace);
	const workspace = operations.open(replayWorkspace);
	const replayStartedAt = new Date();
	if (!Number.isFinite(replayStartedAt.getTime())) throw unavailable();
	const counters = {
		examined: 0,
		applied: 0,
		alreadyApplied: 0,
		quarantined: 0,
		deferred: 0,
	};
	let inputs;
	let main;
	let spool;
	let report;
	try {
		inputs = resolveInputs(inputsSession);
		if (!sameIdentity(workspace, inputs.identity)) throw unavailable();
		const mainCatalog = await inspectOfflineBootstrapSnapshot(
			workspace.mainPath,
		);
		if (
			!["0010", "0011", "0012", "0013", "0014", "0015", "0016", "0017", "0018"].includes(mainCatalog.catalogVersion) ||
			mainCatalog.catalogVerified !== true ||
			mainCatalog.operationalReady !== false
		)
			throw unavailable();
		main = new DatabaseSync(workspace.mainPath);
		spool = new DatabaseSync(workspace.spoolPath);
		operations.assertPinned(replayWorkspace);
		assertDatabase(main);
		assertDatabase(spool);
		const rows = rowsInReceiptOrder(spool, inputs.identity);
		const conflicts = spool
			.prepare("SELECT COUNT(*) AS count FROM intake_spool_conflicts")
			.get()?.count;
		const existingQuarantine = spool
			.prepare(
				"SELECT COUNT(*) AS count FROM intake_spool_intents WHERE state='quarantine'",
			)
			.get()?.count;
		if (
			!Number.isSafeInteger(conflicts) ||
			!Number.isSafeInteger(existingQuarantine) ||
			conflicts < 0 ||
			existingQuarantine < 0
		)
			throw unavailable();
		let blocker = conflicts
			? "CONFLICT_PRESENT"
			: existingQuarantine
				? "QUARANTINE_PRESENT"
				: undefined;
		if (!blocker) {
			const withIdentityLock = localIdentityLock();
			const keyProvider = Object.freeze({
				activeWrite() {
					throw unavailable();
				},
				readById(installationId, purpose, keyId, epochId) {
					if (installationId !== inputs.identity.installationId)
						throw unavailable();
					return Object.freeze({
						key: inputs.keyProvider.readById(purpose, keyId, epochId),
					});
				},
			});
			const clock = Object.freeze({ now: () => new Date(replayStartedAt) });
			const spoolStore = createSpoolStore({
				db: spool,
				installationId: inputs.identity.installationId,
				tenantId: inputs.identity.tenantId,
				generationId: inputs.identity.generationId,
				policyVersion: inputs.identity.policyVersion,
				maxRecords: 1,
				maxPayloadBytes: 1,
				clock,
				keyProvider,
				attestationVerifier: Object.freeze({
					verifyWrite() {
						throw unavailable();
					},
				}),
				withIdentityLock,
				schemaMode: "managed",
			});
			const shared = {
				spoolDb: spool,
				mainDb: main,
				spoolStore,
				installationId: inputs.identity.installationId,
				tenantId: inputs.identity.tenantId,
				policyVersion: inputs.identity.policyVersion,
				clock,
				withIdentityLock,
			};
			const unsubscribe = createUnsubscribeReplay({
				...shared,
				policy: Object.freeze({ allowCurrent: true, allowHistorical: true }),
			});
			const sns = createSnsReplay({
				...shared,
				verifySns: createArchivedSnsVerifier(inputs.trust, replayStartedAt),
			});
			for (const row of rows.slice(0, BATCH_LIMIT)) {
				await new Promise((resolve) => setImmediate(resolve));
				operations.assertPinned(replayWorkspace);
				if (shouldStop()) {
					blocker = "STOP_REQUESTED";
					break;
				}
				counters.examined += 1;
				let outcome;
				try {
					outcome =
						row.kind === "unsubscribe"
							? unsubscribe.replay(row.id)
							: await sns.replay(row.id);
				} catch {
					blocker = "REPLAY_UNCERTAIN";
					break;
				}
				if (outcome?.status === "applied") counters.applied += 1;
				else if (outcome?.status === "already-applied")
					counters.alreadyApplied += 1;
				else if (outcome?.status === "quarantine") {
					counters.quarantined += 1;
					blocker = "REPLAY_QUARANTINED";
					break;
				} else if (outcome?.status === "deferred") {
					counters.deferred += 1;
					blocker =
						outcome.reason === "verifier_unavailable"
							? "ARCHIVED_TRUST_UNAVAILABLE"
							: "PROVIDER_MAPPING_UNAVAILABLE";
					break;
				} else {
					blocker = "REPLAY_UNCERTAIN";
					break;
				}
			}
			if (!blocker && rows.length > BATCH_LIMIT)
				blocker = "BATCH_LIMIT_REACHED";
		}
		assertDatabase(main);
		assertDatabase(spool);
		operations.assertPinned(replayWorkspace);
		report = closedReport({
			workspace,
			inputs,
			startedAt: replayStartedAt,
			counters,
			blocker,
		});
	} catch {
		report = closedReport({
			workspace,
			inputs: undefined,
			startedAt: replayStartedAt,
			counters,
			blocker: "PREFLIGHT_OR_REPLAY_UNAVAILABLE_OR_UNCERTAIN",
		});
	} finally {
		try {
			spool?.close();
		} finally {
			main?.close();
		}
	}
	const reportCapability = operations.sealReport(replayWorkspace, report);
	const artifacts = operations.finalize(replayWorkspace, reportCapability);
	return Object.freeze({ ...report, artifacts });
}
