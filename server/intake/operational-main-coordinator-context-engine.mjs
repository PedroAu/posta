import {requireSynchronousGuard} from './guard-result.mjs';
import {captureOwnerTestRequest,ownerTestInspectOperation} from '../owner-test-contract.mjs';
import {isOwnerSesCoordinator} from './operational-owner-ses-coordinator.mjs';
import {authorizeOwnerTest,captureOwnerTestProvider,ownerTestKinds,inspectNewOwnerTest,ownerTestPlan,
  prepareOwnerTest,ownerTestDelivery,assertOwnerTestCurrent,markOwnerTestStarted,finishOwnerTest,ownerTestReceipt,ownerTestAuthorityId} from './operational-owner-test.mjs';
import {operationalOwnerTestIdentity} from './operational-supervisor-scope.mjs';
import {assertFreshOwnerTestDiagnostics} from './operational-provider-diagnostics-channel.mjs';
import {campaignRevisionFixtureKind, campaignRevisionFixtureEnabled, FIXTURE_REVISION_RECEIPT_SCHEMA_PIN} from './operational-campaign-revision-fixture.mjs';
import {captureOperationalCampaignRevisionFixtureRequest, authorizeOperationalCampaignRevisionFixture, fixtureCampaignRevisionClock} from './operational-campaign-revision-domain.mjs';
import {campaignRevisionRequestWindowEndInTransaction, executeCampaignRevisionReceiptInTransaction, inspectCampaignRevisionReceiptInTransaction} from '../campaign-revision-receipts.mjs';
import {checkpointBusinessCatalogueHashV2,supportsStageRevisionIdentitySchemaV2} from './stage-revision-identity-schema-v2.mjs';
import {campaignRevisionInspectOperation,validCampaignRevisionInspectId} from '../campaign-approval-inspection-contract.mjs';
import {proveOperationalQueueResult,finishOperationalQueueResult,closeOperationalQueueResult} from './operational-queue-result-readset.mjs';
import {proveOperationalUnsubscribeInspect,finishOperationalUnsubscribeInspect,closeOperationalUnsubscribeInspect} from './operational-unsubscribe-readset.mjs';
import {proveOperationalQueueReplay,finishOperationalQueueReplay,closeOperationalQueueReplay} from './operational-queue-replay-readset.mjs';
import {verifySnsNotificationBody} from './sns-notification-verifier.mjs';
import {capturePublicTokenLookup,inspectPublicTokenInSnapshot} from './operational-public-token-domain.mjs';
import {applyQueueControl,inspectQueueControl,queueAuthorityId} from './operational-queue-controls.mjs';
import {captureOperationalQueueRequest,authorizeOperationalQueueRequest,inspectOperationalQueueRequest} from './operational-queue-domain.mjs';
import {inspectOperationalSessionReadSet} from './operational-session-readset.mjs';
import {captureOperationalAuthRequest,readOperationalLoginCandidate,verifyOperationalLoginPassword,discardOperationalAuthPassword,inspectOperationalAuthRequest,operationalAuthAuthorityId,newOperationalSessionMaterial,operationalLogoutFingerprint,applyOperationalAuthRequest} from './operational-auth-domain.mjs';
import { prepareScheduleMaterializationV2, applyScheduleMaterializationV2, resolveScopedScheduleWriteStepV2 } from "./schedule-materialization-v2.mjs";
import { captureMainCheckpointV2ReadRoots, describeMainCheckpointV2ReadRoots, pageMainCheckpointV2DueIntents } from "./main-checkpoint-v2-gateway.mjs";
import { stageScheduleBatch, publishScheduleStage, inspectScheduleMaterialization, inspectScheduleStage, scheduleMaterializationIdentity, scheduleStepAuthorityId } from "../campaign-schedule-staging.mjs";
import { refreshProviderDiagnostics, assertFreshProviderDiagnostics } from "./operational-provider-diagnostics-channel.mjs";
import { assertOperationalSupervisorSession, resolveOperationalSupervisorMode, sampleOperationalSupervisorClock, assertOperationalSupervisorClock, operationalRevisionFixtureClockBounds } from "./operational-supervisor-scope.mjs";
import { captureProviderDiagnosticsConfig } from "./provider-diagnostics-contract.mjs";
import { captureOperationalScheduleRequest, authorizeOperationalScheduleRequest, operationalScheduleAuthorityId, applyOperationalScheduleRequest, operationalScheduleStore } from "./operational-schedule-domain.mjs";
import { createOperationalMainCommitExecutor, inspectConfirmedCompactResult } from "./async-commit-executor-engine.mjs";
import {
	authorizeOperationalConsentRequest,
	captureOperationalConsentRequest,
	consentDomainFailure,
	operationalConsentAuthorityId,
	validOperationalOwnerEmail,
} from "./operational-consent-domain.mjs";
import {
	closeConsentOperationInTransaction,
	executeConsentOperationInTransaction,
} from "../consent-operations.mjs";
import {
	beginOperationalSupervisorScope,
	assertOperationalSupervisorScope,
	endOperationalSupervisorScope,
	closeOperationalSupervisorSession,
} from "./operational-supervisor-scope.mjs";
import { createHash } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readSync,
	realpathSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { capturePlainData } from "../plain-data.mjs";
import {
	createFreshnessJournalVerifier,
	createMainCheckpointV2JournalHeadVerifier,
	authenticateMainCheckpointV2JournalHead,
	inspectMainCheckpointV2IndexedHead,
	createMainCheckpointV2JournalVerifier,
	inspectFreshnessJournal,
	closeFreshnessJournalVerifier,
} from "./freshness-journal-verifier.mjs";
import { parseMainCheckpointAnchor, assertMainCheckpointV2AnchorBinding } from "./main-checkpoint-v2-anchor.mjs";
import { openMainCheckpointV2Gateway, describeMainCheckpointV2Gateway, closeMainCheckpointV2Gateway } from "./main-checkpoint-v2-gateway.mjs";
import { openMainMigrationSourceForAnchor, verifyMainMigrationSourceLineage, auditMainMigrationSourceProjection, assertMainMigrationSource, closeMainMigrationSource, mainMigrationSourcePaths } from "./operational-main-migration-source.mjs";
import { assertOperationalV2DispatchClient, inspectOperationalV2DispatchHandover } from "./operational-v2-dispatch-client.mjs";
import { parseStrictJson } from "./strict-json.mjs";

const unit = "posta-intake-coordinator.service";
const fixed = Object.freeze({
	mainPath: "/var/lib/posta-intake-coordinator/main.sqlite",
	pinPath: "/etc/posta/intake/posta-intake-main-anchor.sha256",
	credentialDirectory: `/run/credentials/${unit}`,
	anchorName: "posta-intake-main-anchor",
	keyName: "posta-intake-main-integrity-key",
	mainFd: 4,
	pinFd: 5,
});
const fields = [
	"protocol",
	"installationId",
	"tenantId",
	"storeId",
	"generationId",
	"epochId",
	"policyVersion",
	"mainPath",
	"mainDev",
	"mainIno",
	"integrityKeySha256",
	"genesis",
	"maxRows",
	"maxBytes",
	"maxJournalEntries",
];
const identityFields = ["installationId", "storeId", "generationId", "epochId"];
const id = /^[A-Za-z0-9._-]{1,128}$/;
const hash = /^[a-f0-9]{64}$/;
const decimal = /^(0|[1-9][0-9]{0,19})$/;
const unavailable = () =>
	new Error("operational main coordinator context unavailable");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const contexts = new WeakMap();
// Only the checked fixture loader can bind the real gateway to its context.
const unsubscribeReceiptFixtureGateways = new WeakMap();
const domainDecisions = new WeakMap();
let productionLoaded = false;
const ownedMainInodes = new Set();
const ownedDescriptors = new Set();

function exact(value, names) {
	const captured = capturePlainData(value, names);
	if (Object.keys(captured).length !== names.length) throw unavailable();
	return captured;
}

function metadata(stat) {
	return Object.freeze({
		dev: stat.dev,
		ino: stat.ino,
		mode: stat.mode,
		uid: stat.uid,
		gid: stat.gid,
		nlink: stat.nlink,
	});
}

function same(left, right) {
	return Object.keys(left).every((key) => left[key] === right[key]);
}

function directory(path, uid, gid, modes = [0o700n]) {
	const stat = lstatSync(path, { bigint: true });
	if (
		!stat.isDirectory() ||
		stat.isSymbolicLink() ||
		realpathSync(path) !== path ||
		stat.uid !== BigInt(uid) ||
		!(Array.isArray(gid) ? gid : [gid]).some(
			(value) => stat.gid === BigInt(value),
		) ||
		!modes.includes(stat.mode & 0o7777n)
	)
		throw unavailable();
	const identity = metadata(stat);
	const { nlink, ...directoryIdentity } = identity;
	return Object.freeze(directoryIdentity);
}

function pinned(fd, path, uid, gid, mode) {
	const stat = fstatSync(fd, { bigint: true });
	const edge = lstatSync(path, { bigint: true });
	if (
		!stat.isFile() ||
		edge.isSymbolicLink() ||
		stat.nlink !== 1n ||
		stat.uid !== BigInt(uid) ||
		!(Array.isArray(gid) ? gid : [gid]).some(
			(value) => stat.gid === BigInt(value),
		) ||
		(stat.mode & 0o7777n) !== BigInt(mode) ||
		!same(metadata(stat), metadata(edge))
	)
		throw unavailable();
	return metadata(stat);
}

function readPinned(fd, path, uid, gid, mode, limit) {
	const pin = pinned(fd, path, uid, gid, mode);
	const before = fstatSync(fd, { bigint: true });
	if (before.size < 1n || before.size > BigInt(limit)) throw unavailable();
	const bytes = Buffer.alloc(Number(before.size));
	try {
		let offset = 0;
		while (offset < bytes.length) {
			const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
			if (count <= 0) throw unavailable();
			offset += count;
		}
		const after = fstatSync(fd, { bigint: true });
		if (
			!same(pin, pinned(fd, path, uid, gid, mode)) ||
			before.size !== after.size ||
			before.mtimeNs !== after.mtimeNs ||
			before.ctimeNs !== after.ctimeNs
		)
			throw unavailable();
		return { bytes, pin, sha256: digest(bytes) };
	} catch (error) {
		bytes.fill(0);
		throw error;
	}
}

function captureAnchor(bytes, config, mainPin, key) {
	const parsed = parseStrictJson(bytes, { maxBytes: 16384, maxDepth: 4 });
 if (["POSTA_INTAKE_MAIN_ANCHOR_V3","POSTA_INTAKE_MAIN_ANCHOR_V4"].includes(parsed.protocol)) {
  const anchor = parseMainCheckpointAnchor(bytes);
  assertMainCheckpointV2AnchorBinding(anchor,{mainDev:mainPin.dev,mainIno:mainPin.ino,integrityKey:key});
  if (!config.fixture && anchor.mainPath !== config.mainPath) throw unavailable();
  return anchor;
 }
	const anchor = exact(
		parsed,
		parsed.protocol === "POSTA_INTAKE_MAIN_ANCHOR_V2"
			? [...fields, "ownerEmail"]
			: fields,
	);
	const genesis = exact(anchor.genesis, [
		"position",
		"version",
		"commitment",
		"snapshot",
	]);
	if (
		!["POSTA_INTAKE_MAIN_ANCHOR_V1", "POSTA_INTAKE_MAIN_ANCHOR_V2"].includes(
			anchor.protocol,
		) ||
		(anchor.protocol === "POSTA_INTAKE_MAIN_ANCHOR_V2" &&
			!validOperationalOwnerEmail(anchor.ownerEmail)) ||
		anchor.storeId !== "main" ||
		anchor.mainPath !== config.mainPath ||
		anchor.mainDev !== String(mainPin.dev) ||
		anchor.mainIno !== String(mainPin.ino) ||
		anchor.integrityKeySha256 !== digest(key) ||
		![...identityFields, "tenantId", "policyVersion"].every(
			(name) => typeof anchor[name] === "string" && id.test(anchor[name]),
		) ||
		!["position", "version"].every(
			(name) =>
				typeof anchor.genesis[name] === "string" &&
				decimal.test(anchor.genesis[name]) &&
				BigInt(anchor.genesis[name]) <= (1n << 64n) - 1n,
		) ||
		!["commitment", "snapshot"].every(
			(name) => typeof genesis[name] === "string" && hash.test(genesis[name]),
		) ||
		!["maxRows", "maxBytes", "maxJournalEntries"].every(
			(name) => Number.isSafeInteger(anchor[name]) && anchor[name] > 0,
		)
	)
		throw unavailable();
	return Object.freeze({ ...anchor, genesis: Object.freeze(genesis) });
}

function productionConfig() {
	const uid = process.getuid?.(),
		gid = process.getgid?.();
	if (
		process.platform !== "linux" ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME ||
		process.env.POSTA_INTAKE_ROLE !== "coordinator" ||
		process.env.CREDENTIALS_DIRECTORY !== fixed.credentialDirectory ||
		process.env.SYSTEMD_EXEC_PID !== String(process.pid) ||
		!/^[a-f0-9]{32}$/.test(process.env.INVOCATION_ID ?? "") ||
		process.argv.length !== 1 ||
		!Number.isSafeInteger(uid) ||
		uid <= 0 ||
		!Number.isSafeInteger(gid) ||
		gid <= 0 ||
		uid !== process.geteuid() ||
		gid !== process.getegid()
	)
		throw unavailable();
	return { ...fixed, uid, gid, pinUid: 0, pinGid: 0, fixture: false };
}

const revisionRecoveryFields = ['operationId', 'operationType', 'expectedVersion', 'previousPosition', 'previousCommitment'];
function sameRevisionRecoveryOperation(left, right) {
  return revisionRecoveryFields.every(key => left[key] === right[key]);
}

async function discoverRevisionFixtureRecovery(client, head) {
  const discovery = await client.discoverPrepared();
  const operation = discovery.operation;
  if (discovery.transport !== 'RESPONSE_RECEIVED' || !['PREPARED','CANCELLING'].includes(discovery.remoteState) ||
      operation?.operationType !== campaignRevisionFixtureKind || !hash.test(operation.operationId)) throw unavailable();
  const matchesPredecessor = operation.expectedVersion === head.version &&
    operation.previousPosition === head.position && operation.previousCommitment === head.commitment;
  const matchesLocalCancellation = discovery.remoteState === 'CANCELLING' &&
    head.last?.operation_type === `cancel-${campaignRevisionFixtureKind}` &&
    head.last.operation_id === operation.operationId && head.last.prior_commitment === operation.previousCommitment &&
    BigInt(operation.expectedVersion) + 2n === BigInt(head.version) &&
    BigInt(operation.previousPosition) + 1n === BigInt(head.position);
  if (!matchesPredecessor && !matchesLocalCancellation) throw unavailable();
  const observation = await client.observe(operation);
  if (observation.transport !== 'RESPONSE_RECEIVED' || observation.remoteState !== discovery.remoteState) throw unavailable();
  return operation;
}
async function load(config, client) {
	const initial = fstatSync(config.mainFd, { bigint: true });
	const inode = `${initial.dev}:${initial.ino}`;
	if (
		ownedMainInodes.has(inode) ||
		ownedDescriptors.has(config.mainFd) ||
		ownedDescriptors.has(config.pinFd) ||
		config.mainFd === config.pinFd
	)
		throw unavailable();
	ownedMainInodes.add(inode);
	ownedDescriptors.add(config.mainFd);
	ownedDescriptors.add(config.pinFd);
	let db, verifier, key, authKey, mainCheckpointV2, migrationSource;
	let context;
    let lineageRecoveryRequired = false, uncommittedRevisionRecovery;
	const credentials = [];
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		if (context) contexts.delete(context);
		try {
			if (verifier) closeFreshnessJournalVerifier(verifier);
            closeMainCheckpointV2Gateway(mainCheckpointV2);
            closeMainMigrationSource(migrationSource);
		} finally {
			try {
				db?.close();
			} finally {
				key?.fill(0);
                authKey?.fill(0);
				for (const entry of credentials) {
					entry.bytes.fill(0);
					if (!entry.borrowed) closeSync(entry.fd);
				}
				try {
					closeSync(config.mainFd);
				} finally {
					try {
						closeSync(config.pinFd);
					} finally {
						ownedMainInodes.delete(inode);
						ownedDescriptors.delete(config.mainFd);
						ownedDescriptors.delete(config.pinFd);
					}
				}
			}
		}
	};
	try {
		const remoteIdentity = assertOperationalV2DispatchClient(
			client,
			config.fixture ? undefined : "host",
		);
		const mainDirectory = directory(
			dirname(config.mainPath),
			config.uid,
			config.gid,
		);
		const credentialDirectory = directory(
			config.credentialDirectory,
			config.uid,
			[0, config.gid],
			[0o500n, 0o700n],
		);
		const mainPin = pinned(
			config.mainFd,
			config.mainPath,
			config.uid,
			config.gid,
			0o600,
		);
		const anchorPin = readPinned(
			config.pinFd,
			config.pinPath,
			config.pinUid,
			config.pinGid,
			0o444,
			65,
		);
		credentials.push({ ...anchorPin, fd: config.pinFd, borrowed: true });
		for (const name of [fixed.anchorName, fixed.keyName]) {
			const path = join(config.credentialDirectory, name);
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
			try {
				credentials.push({
					...readPinned(
						fd,
						path,
						config.uid,
						[0, config.gid],
						0o400,
						name === fixed.keyName ? 32 : 16384,
					),
					fd,
					path,
				});
			} catch (error) {
				closeSync(fd);
				throw error;
			}
		}
		const [, anchorEntry, keyEntry] = credentials;
		if (
			keyEntry.bytes.length !== 32 ||
			anchorPin.bytes.toString("ascii") !== `${anchorEntry.sha256}\n`
		)
			throw unavailable();
		key = Buffer.from(keyEntry.bytes);
		const anchor = captureAnchor(anchorEntry.bytes, config, mainPin, key);
        if(anchor.protocol==='POSTA_INTAKE_MAIN_ANCHOR_V4'){
            const path=join(config.credentialDirectory,'posta-intake-auth-key'),fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);
            try{const entry={...readPinned(fd,path,config.uid,[0,config.gid],0o400,32),fd,path};credentials.push(entry);
              if(entry.bytes.length!==32||entry.sha256!==anchor.authFingerprintKeySha256)throw unavailable();
              authKey=Buffer.from(entry.bytes);
            }catch(error){if(!credentials.some(entry=>entry.fd===fd))closeSync(fd);throw error;}
        }

		if (identityFields.some((name) => anchor[name] !== remoteIdentity[name]))
			throw unavailable();
		const check = () => {
            if (migrationSource) assertMainMigrationSource(migrationSource);
			if (
				closed ||
				!same(
					mainDirectory,
					directory(dirname(config.mainPath), config.uid, config.gid),
				) ||
				!same(
					credentialDirectory,
					directory(
						config.credentialDirectory,
						config.uid,
						[0, config.gid],
						[0o500n, 0o700n],
					),
				) ||
				!same(
					mainPin,
					pinned(config.mainFd, config.mainPath, config.uid, config.gid, 0o600),
				)
			)
				throw unavailable();
			assertOperationalV2DispatchClient(
				client,
				config.fixture ? undefined : "host",
			);
			for (const entry of credentials) {
				const value = readPinned(
					entry.fd,
					entry.path ?? config.pinPath,
					entry.borrowed ? config.pinUid : config.uid,
					entry.borrowed ? config.pinGid : [0, config.gid],
					entry.borrowed ? 0o444 : 0o400,
					entry.bytes.length,
				);
				try {
					if (!same(value.pin, entry.pin) || value.sha256 !== entry.sha256)
						throw unavailable();
				} finally {
					value.bytes.fill(0);
				}
			}
			for (const suffix of ["-wal", "-shm"]) {
				try {
					const stat = lstatSync(config.mainPath + suffix, { bigint: true });
					if (
						!stat.isFile() ||
						stat.nlink !== 1n ||
						stat.uid !== BigInt(config.uid) ||
						stat.gid !== BigInt(config.gid) ||
						(stat.mode & 0o7777n) !== 0o600n
					)
						throw unavailable();
				} catch (error) {
					if (error.code !== "ENOENT") throw error;
				}
			}
			return true;
		};
		check();
		const descriptor =
			process.platform === "linux"
				? `/proc/self/fd/${config.mainFd}`
				: `/dev/fd/${config.mainFd}`;
		db = new DatabaseSync(
			config.fixture && process.platform !== "linux"
				? config.mainPath
				: descriptor,
			{ readOnly: false },
		);
		// Admission is not available until the supervisor can issue its operation
		// scope. Own the writable connection, but keep SQLite query-only here.
		db.exec(
			"PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0; PRAGMA query_only=ON",
		);
		const files = db.prepare("PRAGMA database_list").all();
		if (
			files.length !== 1 ||
			files[0].name !== "main" ||
			![descriptor, config.mainPath].includes(files[0].file) ||
			(!config.fixture &&
				db.prepare("PRAGMA journal_mode").get().journal_mode !== "wal")
		)
			throw unavailable();
		const verifierConfig = {
			db,
			...Object.fromEntries(
				[
					...identityFields,
					"policyVersion",
					"genesis",
					"maxRows",
					"maxBytes",
					"maxJournalEntries",
				].map((name) => [name, anchor[name]]),
			),
			integrityKey: key,
			assertFence: check,
			resourceKind: "main",
			orderedSpool: false,
        };
        if (["POSTA_INTAKE_MAIN_ANCHOR_V3","POSTA_INTAKE_MAIN_ANCHOR_V4"].includes(anchor.protocol)) {
            migrationSource = openMainMigrationSourceForAnchor({fixture:config.fixture,
                directory:config.fixture?join(dirname(config.mainPath),"migration"):mainMigrationSourcePaths.directory,
                credentialDirectory:config.credentialDirectory,uid:config.uid,gid:config.gid,ownerUid:config.fixture?config.uid:0,
                maxRows:anchor.maxRows,maxBytes:anchor.maxBytes},anchor);
            verifyMainMigrationSourceLineage(migrationSource,{anchor,targetKey:key,verifiedHandover:inspectOperationalV2DispatchHandover(client,config.fixture?undefined:"host")});
            const bootstrap=createMainCheckpointV2JournalHeadVerifier(verifierConfig);
            try {
                db.exec("BEGIN");
                const authenticated=authenticateMainCheckpointV2JournalHead(bootstrap);
                auditMainMigrationSourceProjection(migrationSource,verifierConfig,anchor);
                mainCheckpointV2=openMainCheckpointV2Gateway({...verifierConfig,expectedRoot:authenticated.snapshot});
                const catalogue=describeMainCheckpointV2Gateway(mainCheckpointV2);
                if(catalogue.schemaHash!==anchor.checkpoint.schemaHash || catalogue.indexCatalogHash!==anchor.checkpoint.indexCatalogHash) throw unavailable();
            } finally {
                if(db.isTransaction)db.exec("ROLLBACK");
                closeFreshnessJournalVerifier(bootstrap);
            }
            verifier=createMainCheckpointV2JournalVerifier(verifierConfig,mainCheckpointV2);
        } else verifier=createFreshnessJournalVerifier(verifierConfig);
        if(authKey){
            const columns=db.prepare('PRAGMA table_info(logout_operation_keys)').all();
            if(!columns.some(row=>row.name==='key_id')||!columns.some(row=>row.name==='state')||db.prepare("SELECT 1 FROM logout_operations o LEFT JOIN logout_operation_keys k ON k.operation_id=o.operation_id WHERE k.key_id IS NULL OR k.key_id!=? OR k.state!='confirmed' LIMIT 1").get(anchor.authFingerprintKeyId)||db.prepare('SELECT 1 FROM logout_operation_keys k LEFT JOIN logout_operations o ON o.operation_id=k.operation_id WHERE o.operation_id IS NULL LIMIT 1').get())throw unavailable();
        }
        db.exec("BEGIN");
		let head, revisionFixtureCatalogue = false;
		try {
			head = await inspectFreshnessJournal(verifier);
            revisionFixtureCatalogue = config.fixture && campaignRevisionFixtureEnabled() &&
              checkpointBusinessCatalogueHashV2(db) === FIXTURE_REVISION_RECEIPT_SCHEMA_PIN;
		} finally {
			if (db.isTransaction) db.exec("ROLLBACK");
		}
		check();
		const remote = await client.observeHead({
			expectedVersion: head.version,
			previousPosition: head.position,
			previousCommitment: head.commitment,
		});
		check();
		if (
			remote.transport !== "RESPONSE_RECEIVED" ||
			!["CONFIRMED", "UNCERTAIN"].includes(remote.remoteState)
		)
			throw unavailable();
		if (mainCheckpointV2) {
            // Historical signed materials do not establish current authority.
            // This fixed RPC must observe the selected lineage AND this head.
            let finalized;
            if(remote.remoteState === "CONFIRMED") {
                finalized=await client.observeFinalization({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
                if(finalized.transport!=="RESPONSE_RECEIVED" || finalized.remoteState!=="CONFIRMED") throw unavailable();
            } else {
                const last=head.last;
                if(last && BigInt(last.version)>=2n && BigInt(last.position)>=1n &&
                    last.position===head.position && last.version===head.version && last.commitment===head.commitment && last.snapshot===head.snapshot &&
                    !last.operation_type.startsWith("cancel-")) {
                    const causal={operationId:last.operation_id,operationType:last.operation_type,
                        expectedVersion:String(BigInt(last.version)-2n),previousPosition:String(BigInt(last.position)-1n),
                        previousCommitment:last.prior_commitment,position:last.position,nextCommitment:last.commitment};
                    finalized=await client.observeFinalizationPrepared(causal);
                    lineageRecoveryRequired=finalized.transport==="RESPONSE_RECEIVED" && finalized.remoteState==="PREPARED";
                }
                if (!lineageRecoveryRequired) {
                    if (!revisionFixtureCatalogue) throw unavailable();
                    uncommittedRevisionRecovery = await discoverRevisionFixtureRecovery(client, head);
                }
            }
            check();
        }
        // Recheck the complete journal after the asynchronous authority request.
		db.exec("BEGIN");
		let current;
		try {
			current = await inspectFreshnessJournal(verifier);
		} finally {
			if (db.isTransaction) db.exec("ROLLBACK");
		}
		if (
			["position", "version", "commitment", "snapshot"].some(
				(name) => current[name] !== head[name],
			)
		)
			throw unavailable();
		check();
		context = Object.freeze({
			status() {
				try {
					check();
				} catch (error) {
					close();
					throw error;
				}
				return Object.freeze({
					mainDatabaseAvailable: true,
					journalValidationObserved: true,
					headPosition: head.position,
					headVersion: head.version,
					authorityHeadObserved: remote.remoteState === "CONFIRMED",
					recoveryRequired: remote.remoteState !== "CONFIRMED",
					domainOperationsConfigured:
						["POSTA_INTAKE_MAIN_ANCHOR_V2","POSTA_INTAKE_MAIN_ANCHOR_V3","POSTA_INTAKE_MAIN_ANCHOR_V4"].includes(anchor.protocol),
					writeScopeAvailable: false,
					admission: false,
					send: false,
					productionReady: false,
				});
			},
			close,
		});
		contexts.set(context, {
            anchorSha256: anchorEntry.sha256,
			db,
			verifier,
            mainCheckpointV2,
            lineageRecoveryRequired,
            uncommittedRevisionRecovery,
			key,
            authKey,
			client,
			check,
			anchor,
			mainPin,
			config,
			recoveryRequired: remote.remoteState !== "CONFIRMED",
			updateHead(value) {
				head = value;
			},
		});
		if (mainCheckpointV2 && revisionFixtureCatalogue) unsubscribeReceiptFixtureGateways.set(mainCheckpointV2, context);
		return context;
	} catch (error) {
		close();
		if (config.fixture) throw error;
		throw unavailable();
	}
}

export async function loadOperationalMainCoordinatorContext(
	client,
	...unexpected
) {
	if (unexpected.length !== 0 || productionLoaded) throw unavailable();
	const config = productionConfig();
	productionLoaded = true;
	return load(config, client);
}

export async function loadOperationalMainCoordinatorContextFixture(
	options,
	client,
) {
	if (
		process.env.NODE_ENV !== "test" ||
		process.env.POSTA_TEST_SLICE !== "1" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME
	)
		throw unavailable();
	const config = exact(options, [
		"mainPath",
		"pinPath",
		"credentialDirectory",
		"mainFd",
		"pinFd",
		"uid",
		"gid",
	]);
	return load(
		{ ...config, pinUid: config.uid, pinGid: config.gid, fixture: true },
		client,
	);
}

export function operationalMainCoordinatorContextIdentity() {
	return fixed;
}

export function assertOperationalMainCoordinatorContext(context) {
	const state = contexts.get(context);
	if (!state) throw unavailable();
	try {
		state.check();
	} catch (error) {
		context.close();
		throw error;
	}
	return Object.freeze({
		...Object.fromEntries(
			[...identityFields, "tenantId", "policyVersion"].map((name) => [
				name,
				state.anchor[name],
			]),
		),
		mainDev: String(state.mainPin.dev),
		mainIno: String(state.mainPin.ino),
	});
}

export function assertOperationalUnsubscribeReceiptFixtureGateway(gateway) {
  const context = unsubscribeReceiptFixtureGateways.get(gateway), state = contexts.get(context);
  if (!campaignRevisionFixtureEnabled() || !state?.config.fixture || state.mainCheckpointV2 !== gateway ||
      state.db.isTransaction !== true) throw unavailable();
  assertOperationalMainCoordinatorContext(context);
}

export function assertOperationalMainProviderConfig(context, input) {
  const identity = assertOperationalMainCoordinatorContext(context);
  const config = captureProviderDiagnosticsConfig(input);
  const state = contexts.get(context);
  if (!["POSTA_INTAKE_MAIN_ANCHOR_V2","POSTA_INTAKE_MAIN_ANCHOR_V3","POSTA_INTAKE_MAIN_ANCHOR_V4"].includes(state.anchor.protocol) || config.ownerEmail !== state.anchor.ownerEmail ||
      ["installationId", "generationId", "epochId", "tenantId"].some((key) => config[key] !== identity[key])) throw unavailable();
  return config;
}

// Fixed certificate configuration must name the exact anchor already pinned by
// FD5; equal generation IDs alone do not select a trusted certificate policy.
export function assertOperationalMainCertificateConfig(context, config) {
 const identity=assertOperationalMainCoordinatorContext(context),state=contexts.get(context);
 if(!config||config.mainAnchorSha256!==state.anchorSha256||
  ["installationId","tenantId","storeId","generationId","epochId","policyVersion"].some(key=>config[key]!==identity[key]))throw unavailable();
 return true;
}

// The executor can verify ownership without obtaining any handle from this API.
export function assertOperationalMainExecutorMaterial(context, material) {
	const state = contexts.get(context);
	if (
		!state ||
		material.db !== state.db ||
        material.mainCheckpointV2 !== state.mainCheckpointV2 ||
		material.authority !== state.client ||
		material.integrityKey !== state.key ||
		material.genesis !== state.anchor.genesis ||
		[
			...identityFields,
			"policyVersion",
			"maxRows",
			"maxBytes",
			"maxJournalEntries",
		].some((name) => material[name] !== state.anchor[name])
	)
		throw unavailable();
	assertOperationalMainCoordinatorContext(context);
	return true;
}

export async function executeOperationalMainOperation(
	context,
	session,
	operationKind,
	payload,
) {
	return executeMainOperation(context, session, operationKind, payload);
}

async function executeMainOperation(
	context,
	session,
	operationKind,
	payload,
	decision,
) {
	const state = contexts.get(context);
	if (
		!state ||
		state.operationBusy ||
        (state.lineageRecoveryRequired && operationKind!=="reconcile-committed") ||
        (state.uncommittedRevisionRecovery && operationKind!=="reconcile-uncommitted") ||
		(state.domainBusy && !decision) ||
		(state.recoveryRequired && ["consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume", ...ownerTestKinds, campaignRevisionFixtureKind].includes(operationKind))
	)
		throw unavailable();
	if(["queue-operation","queue-resume",...ownerTestKinds,campaignRevisionFixtureKind].includes(operationKind)&&!decision)throw unavailable();
	if(operationKind===campaignRevisionFixtureKind &&
       (!campaignRevisionFixtureEnabled() || !state.config.fixture || !state.mainCheckpointV2)) throw unavailable();
	const input =
		operationKind === "consent-grant"
			? exact(payload, ["contact", "purpose", "actor", "evidence"])
			: exact(payload, []);
	assertOperationalMainCoordinatorContext(context);
	state.operationBusy = true;
	let executor;
	try {
        if((state.lineageRecoveryRequired || state.uncommittedRevisionRecovery) &&
            (await resolveOperationalSupervisorMode(session,context)).mode!=="recovery") throw unavailable();
		const scope = await beginOperationalSupervisorScope(
			session,
			context,
			operationKind,
			decision,
		);
		assertOperationalSupervisorScope(scope, context, operationKind);
        if(decision && domainDecisions.get(decision)?.incremental) domainDecisions.get(decision).scope=scope;
		const material = {
			domainDecision: decision,
            mainCheckpointV2:state.mainCheckpointV2,
			db: state.db,
			authority: state.client,
			integrityKey: state.key,
			...Object.fromEntries(
				[
					...identityFields,
					"policyVersion",
					"genesis",
					"maxRows",
					"maxBytes",
					"maxJournalEntries",
				].map((name) => [name, state.anchor[name]]),
			),
		};
		executor = createOperationalMainCommitExecutor(context, scope, material);
		assertOperationalSupervisorScope(scope, context, operationKind);
		state.db.exec("PRAGMA query_only=OFF");
		const result = await executor.execute(
			operationKind === "consent-grant"
				? { ...input, tenant: state.anchor.tenantId }
				: undefined,
		);
		assertOperationalSupervisorScope(scope, context, operationKind);
		state.db.exec("PRAGMA query_only=ON");
		state.db.exec("BEGIN");
		try {
			const compactHead=inspectConfirmedCompactResult(result,context,decision,scope);
            if(compactHead){
              const current=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);
              if(['position','version','commitment','snapshot'].some(key=>current[key]!==compactHead[key]))throw unavailable();
              state.updateHead(current);
            }else state.updateHead(await inspectFreshnessJournal(state.verifier));
		} finally {
			if (state.db.isTransaction) state.db.exec("ROLLBACK");
		}
		assertOperationalSupervisorScope(scope, context, operationKind);
		await endOperationalSupervisorScope(scope, context);
		state.check();
		if (!["consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish", "queue-operation", "queue-resume", ...ownerTestKinds, campaignRevisionFixtureKind].includes(operationKind)) context.close();
		return result;
	} catch {
		try {
			closeOperationalSupervisorSession(session);
		} finally {
			context.close();
		}
		throw unavailable();
	} finally {
		executor?.close();
		state.operationBusy = false;
	}
}

export function assertOperationalConsentDecision(
	context,
	decision,
	operationKind = "consent-grant",
) {
	const state = contexts.get(context);
	const value = domainDecisions.get(decision);
	if (
		!state ||
		!value ||
		value.context !== context ||
		operationKind !== value.kind ||
		!value.active
	)
		throw unavailable();
	assertOperationalMainCoordinatorContext(context);
	if (ownerTestKinds.includes(value.kind)) value.checkFence();
  if (value.window) assertFreshProviderDiagnostics(value.channel, value.observation, value.providerConfig);
	return Object.freeze({ operationId: value.authorityId, ...(value.window ? {window:value.window} : {}) });
}

// Fixed internal issuer: public request data cannot select the compact path.
export function resolveOperationalCompactWriteDecision(context,decision,scope){
 const state=contexts.get(context),value=domainDecisions.get(decision);
 if(!state || !value || value.context!==context || !value.active)throw unavailable();
 if(!state.mainCheckpointV2 || !['schedule-stage','schedule-publish'].includes(value.kind) || !value.incremental)return null;
 const step=resolveScopedScheduleWriteStepV2(value.incremental.decision,state.mainCheckpointV2);
 if(!step || step!==value.incremental.step || (step==='publish')!==(value.kind==='schedule-publish'))return null;
 assertOperationalConsentDecision(context,decision,value.kind);
 const grant=assertOperationalSupervisorScope(scope,context,value.kind);
 if(value.scope!==scope || !state.operationBusy || grant.operationId!==value.authorityId)throw unavailable();
 return Object.freeze({gateway:state.mainCheckpointV2,decision:value.incremental.decision,root:value.incrementalRoot,operationId:value.authorityId,step});
}

// Only the original private decision can select a mutation. The executor
// supplies its short-lived statement capability, never a connection handle.
export function applyOperationalConsentDecision(context, decision, tx) {
	const value = domainDecisions.get(decision);
	assertOperationalConsentDecision(context, decision, value?.kind);
	const state = contexts.get(context);
	if (value.kind === 'owner-test-prepare') return prepareOwnerTest(tx,state.anchor,value.plan);
  if (value.kind === 'owner-test-finish') return finishOwnerTest(tx,value.plan,value.providerId,value.notStarted);
  if (["schedule-stage", "schedule-publish"].includes(value.kind)) {
      if(value.incremental) {
        const receipt=captureMainCheckpointV2ReadRoots(state.mainCheckpointV2,{expectedGlobalRoot:value.incrementalRoot});
        return applyScheduleMaterializationV2(tx,value.incremental.decision,{gateway:state.mainCheckpointV2,receipt,
            assertFence:()=>{assertOperationalSupervisorScope(value.scope,context,value.kind);return true;}});
      }
      const args = value.args;
      // The recorded timestamp comes from the trusted preflight sample. The
      // scope also bounds current time at every statement and before commit.
      return (value.kind === "schedule-stage" ? stageScheduleBatch : publishScheduleStage)(tx,args);
    }
	if (["queue-operation","queue-resume"].includes(value.kind)) {
      const args=value.cleanupInternal?value.args:authorizeOperationalQueueRequest(tx,state.anchor,value.request);
      if(queueAuthorityId(state.anchor,args,value.request,value.plan)!==value.authorityId)throw unavailable();
      return applyQueueControl(tx,args,value.request,value.plan);
    }
	if (value.kind === "auth-session") return applyOperationalAuthRequest(tx,state.anchor,value.request,value.candidate,value.sessionMaterial,value.authFingerprint);
	if (value.kind === campaignRevisionFixtureKind) {
      const store = operationalScheduleStore(tx);
      const bounds = operationalRevisionFixtureClockBounds(value.session, context, value.clock);
      const {sessionNow} = fixtureCampaignRevisionClock(bounds, null);
      const input = authorizeOperationalCampaignRevisionFixture(tx, state.anchor, value.request, sessionNow);
      const receipt = inspectCampaignRevisionReceiptInTransaction(store, input);
      if (receipt.authorityId !== value.authorityId || receipt.result) throw unavailable();
      const {writeNow} = fixtureCampaignRevisionClock(bounds, campaignRevisionRequestWindowEndInTransaction(store, input));
      return executeCampaignRevisionReceiptInTransaction(store, input, writeNow);
    }
	if (value.kind === "schedule-operation") return applyOperationalScheduleRequest(tx, state.anchor, value.request, value.authorityId);
	const { args } = authorizeOperationalConsentRequest(
		tx,
		state.anchor,
		value.request,
	);
	if (
		operationalConsentAuthorityId(state.anchor, value.request, args) !==
		value.authorityId
	)
		throw unavailable();
	return value.request.operation === "consent.close"
		? closeConsentOperationInTransaction(tx, args)
		: executeConsentOperationInTransaction(tx, args);
}

export async function executeOperationalConsentRequest(
	context,
	session,
	input,
) {
	const request = captureOperationalConsentRequest(input);
	const state = contexts.get(context);
	if (
		!state ||
		state.operationBusy ||
		state.domainBusy ||
		state.recoveryRequired
	)
		throw consentDomainFailure(503);
	state.domainBusy = true;
	let decision;
	try {
		assertOperationalMainCoordinatorContext(context);
		// Check authorization before remote work, then revalidate it after every
		// asynchronous head observation and again inside the write transaction.
		authorizeOperationalConsentRequest(state.db, state.anchor, request);
		state.db.exec("BEGIN");
		let head;
		try {
			head = await inspectFreshnessJournal(state.verifier);
		} finally {
			if (state.db.isTransaction) state.db.exec("ROLLBACK");
		}
		const remote = await state.client.observeHead({
			expectedVersion: head.version,
			previousPosition: head.position,
			previousCommitment: head.commitment,
		});
		assertOperationalMainCoordinatorContext(context);
		if (
			remote.transport !== "RESPONSE_RECEIVED" ||
			remote.remoteState !== "CONFIRMED"
		) {
			state.recoveryRequired = true;
			throw consentDomainFailure(503);
		}
		state.db.exec("BEGIN");
		try {
			const current = await inspectFreshnessJournal(state.verifier);
			if (
				["version", "position", "commitment", "snapshot"].some(
					(name) => current[name] !== head[name],
				)
			)
				throw unavailable();
		} finally {
			if (state.db.isTransaction) state.db.exec("ROLLBACK");
		}
		const { args, result } = authorizeOperationalConsentRequest(
			state.db,
			state.anchor,
			request,
		);
		if (request.operation === "consent.inspect" || result.state !== "absent")
			return Object.freeze(result);
		decision = Object.freeze({});
		domainDecisions.set(decision, {
			kind: "consent-grant",
			context,
			request,
			active: true,
			authorityId: operationalConsentAuthorityId(state.anchor, request, args),
		});
		const committed = await executeMainOperation(
			context,
			session,
			"consent-grant",
			{
				contact: args.contact,
				actor: args.actor,
				purpose: args.purpose ?? "close",
				evidence: args.evidence ?? "close",
			},
			decision,
		);
		return Object.freeze(committed.value);
	} finally {
		if (decision) domainDecisions.get(decision).active = false;
		state.domainBusy = false;
	}
}

export async function executeOperationalAuthRequest(context,session,input) {
 let request=captureOperationalAuthRequest(input),candidate,decision,authFingerprint;
 const state=contexts.get(context);
 if(!state||state.operationBusy||state.domainBusy||state.recoveryRequired)throw consentDomainFailure(503);
 state.domainBusy=true;
 try{
  assertOperationalMainCoordinatorContext(context);
  if((await resolveOperationalSupervisorMode(session,context)).mode!=='normal')throw consentDomainFailure(503);
  assertOperationalSupervisorSession(session,context);
  if(request.operation!=='auth.inspect'&&!state.authKey)throw consentDomainFailure(503);
  if(request.operation==='auth.logout')authFingerprint=operationalLogoutFingerprint(request,state.anchor.authFingerprintKeyId,state.authKey);
  const indexedSession=request.operation==='auth.inspect'&&state.mainCheckpointV2;
  let head;
  state.db.exec('BEGIN');
  try{
   head=indexedSession?inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2):await inspectFreshnessJournal(state.verifier);
   assertOperationalSupervisorSession(session,context);
   if(request.operation==='auth.login')candidate=readOperationalLoginCandidate(state.db,state.anchor,request);
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  if(request.operation==='auth.login'){
   if(state.db.isTransaction)throw unavailable();
   const verified=await verifyOperationalLoginPassword(request,candidate);
   assertOperationalSupervisorSession(session,context);
   request=discardOperationalAuthPassword(request);
   if(!verified)throw consentDomainFailure(401);
  }
  assertOperationalSupervisorSession(session,context);
  const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
  assertOperationalSupervisorSession(session,context);
  if(remote.transport!=='RESPONSE_RECEIVED'||remote.remoteState!=='CONFIRMED'){state.recoveryRequired=true;throw consentDomainFailure(503);}
  let result;
  state.db.exec('BEGIN');
  try{
   const current=indexedSession?inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2):await inspectFreshnessJournal(state.verifier);
   assertOperationalSupervisorSession(session,context);
   if(['version','position','commitment','snapshot'].some(name=>current[name]!==head[name]))throw unavailable();
   if(indexedSession)result=inspectOperationalSessionReadSet(state.mainCheckpointV2,current.snapshot,state.anchor,request.session,Date.now());
   if(result===undefined){
    if(indexedSession){const full=await inspectFreshnessJournal(state.verifier);assertOperationalSupervisorSession(session,context);if(['version','position','commitment','snapshot'].some(name=>full[name]!==current[name]))throw unavailable();}
    result=inspectOperationalAuthRequest(state.db,state.anchor,request,candidate,authFingerprint);
   }
   if(indexedSession){const final=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);if(['version','position','commitment','snapshot'].some(name=>final[name]!==current[name]))throw unavailable();}
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  assertOperationalSupervisorSession(session,context);
  if(result!==null)return result;
  decision=Object.freeze({});
  domainDecisions.set(decision,{kind:'auth-session',context,request,candidate,authFingerprint,active:true,authorityId:operationalAuthAuthorityId(state.anchor,request),sessionMaterial:request.operation==='auth.login'?newOperationalSessionMaterial():null});
  const committed=await executeMainOperation(context,session,'auth-session',{},decision);
  assertOperationalSupervisorSession(session,context);
  return Object.freeze(committed.value);
 }finally{
  if(decision)domainDecisions.get(decision).active=false;
  candidate?.password_bytes.fill(0);state.domainBusy=false;
 }
}

// FD7 uses the authenticated 0018 readset and admits 0019 through the
// fixture-owned gateway only. Source 0017 and V1 retain full audits.
// This GET never persists an unsubscribe or authorizes an ACK/send.
async function executeOperationalPublicTokenLookupSelected(context,session,input){
 const request=capturePublicTokenLookup(input),state=contexts.get(context);
 if(!state||state.operationBusy||state.domainBusy||state.recoveryRequired)throw consentDomainFailure(503);
 state.domainBusy=true;
 let proof;
 const sameHead=(left,right)=>['version','position','commitment','snapshot'].every(key=>left[key]===right[key]);
 const fence=()=>{state.check();assertOperationalSupervisorSession(session,context);return true;};
 try{
  assertOperationalMainCoordinatorContext(context);
  if((await resolveOperationalSupervisorMode(session,context)).mode!=='normal')throw consentDomainFailure(503);
  fence();
  let head;
  state.db.exec('BEGIN');
  try{
   if(state.mainCheckpointV2){
    head=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);fence();
    proof=proveOperationalUnsubscribeInspect(state.db,state.mainCheckpointV2,head.snapshot,state.anchor,request,fence);
    if(!proof){
     const full=await inspectFreshnessJournal(state.verifier);fence();
     if(!sameHead(head,full))throw unavailable();
     head=full;
    }else{
     const final=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);fence();
     if(!sameHead(head,final))throw unavailable();
    }
   }else{head=await inspectFreshnessJournal(state.verifier);fence();}
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  fence();
  let remote;
  try{remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});}
  catch{state.recoveryRequired=true;throw unavailable();}
  const confirmed=remote?.transport==='RESPONSE_RECEIVED'&&remote.remoteState==='CONFIRMED';
  if(!confirmed)state.recoveryRequired=true;
  fence();
  if(!confirmed)throw unavailable();
  state.db.exec('BEGIN');let result;
  try{
   const current=proof?inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2):await inspectFreshnessJournal(state.verifier);
   fence();
   if(!sameHead(head,current))throw unavailable();
   result=proof?finishOperationalUnsubscribeInspect(proof,state.db,state.mainCheckpointV2,current.snapshot,state.anchor,request,fence):inspectPublicTokenInSnapshot(state.db,state.anchor,request);
   proof=undefined;
   fence();
   if(state.mainCheckpointV2){
    const final=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);fence();
    if(!sameHead(current,final))throw unavailable();
   }
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  fence();
  if(!result||typeof result.found!=='boolean'||Object.keys(result).length!==1)throw unavailable();
  return Object.freeze({found:result.found});
 }catch{throw consentDomainFailure(503);}
 finally{closeOperationalUnsubscribeInspect(proof);state.domainBusy=false;}
}

export async function executeOperationalPublicTokenLookup(context,session,input){
 return executeOperationalPublicTokenLookupSelected(context,session,input);
}

// Retain an explicit fixture-only entrance for adversarial tests of the same
// selected composition. Callers cannot choose a handler through FD7 payloads.
export async function executeOperationalPublicTokenLookupCandidateFixture(context,session,input){
 if(process.platform!=='linux'||process.env.NODE_ENV!=='test'||process.env.POSTA_TEST_SLICE!=='1'||process.env.AWS_LAMBDA_FUNCTION_NAME!==undefined||!contexts.get(context)?.config.fixture)throw consentDomainFailure(503);
 return executeOperationalPublicTokenLookupSelected(context,session,input);
}

// Boolean-only fixture observation; context.status() reflects loader state and
// may close an invalidated client before this mutable latch can be inspected.
export function inspectOperationalPublicTokenLookupRecoveryLatchFixture(context){
 if(process.platform!=='linux'||process.env.NODE_ENV!=='test'||process.env.POSTA_TEST_SLICE!=='1'||process.env.AWS_LAMBDA_FUNCTION_NAME!==undefined)throw unavailable();
 const state=contexts.get(context);
 if(!state?.config.fixture)throw unavailable();
 return state.recoveryRequired===true;
}

// Hold only the domain mutex across certificate I/O: no SQLite transaction or
// write scope is open, and another FD7 operation cannot replace the FD6 owner.
export async function executeOperationalSnsVerification(context,session,verifier,body){
 const state=contexts.get(context);
 if(!state||state.operationBusy||state.domainBusy||state.recoveryRequired)throw consentDomainFailure(503);
 state.domainBusy=true;
 try{
  if((await resolveOperationalSupervisorMode(session,context)).mode!=='normal')throw consentDomainFailure(503);
  assertOperationalSupervisorSession(session,context);
  const result=await verifySnsNotificationBody(verifier,body);
  try{assertOperationalSupervisorSession(session,context);return result;}
  catch(error){result.evidence.fill(0);throw error;}
 }finally{state.domainBusy=false;}
}

const sameMainHead = (left, right) =>
  ['version', 'position', 'commitment', 'snapshot'].every(key => left[key] === right[key]);

// The executor binds both sides of its own read/write boundary to the
// authenticated head used when issuing the private domain decision.
export function assertOperationalCampaignRevisionFixtureRecovery(context, operation) {
  const state = contexts.get(context);
  if (!state) throw unavailable();
  if (!state.uncommittedRevisionRecovery && operation.operationType !== campaignRevisionFixtureKind) return;
  if (!campaignRevisionFixtureEnabled() || !state.config.fixture || !state.uncommittedRevisionRecovery ||
      !sameRevisionRecoveryOperation(state.uncommittedRevisionRecovery, operation)) throw unavailable();
  assertOperationalMainCoordinatorContext(context);
}

export function assertOperationalCampaignRevisionFixtureHead(context, decision, head) {
  assertOperationalConsentDecision(context, decision, campaignRevisionFixtureKind);
  if (!sameMainHead(domainDecisions.get(decision).head, head)) throw unavailable();
}

export async function executeOperationalCampaignRevisionFixture(context, session, input) {
  const state = contexts.get(context);
  if (!campaignRevisionFixtureEnabled() || !state?.config.fixture || !state.mainCheckpointV2 ||
      state.operationBusy || state.domainBusy || state.recoveryRequired) throw consentDomainFailure(503);
  const request = captureOperationalCampaignRevisionFixtureRequest(input);
  state.domainBusy = true;
  let decision;
  const read = async action => {
    state.db.exec('BEGIN');
    try {
      const head = await inspectFreshnessJournal(state.verifier);
      assertOperationalSupervisorSession(session, context);
      if (checkpointBusinessCatalogueHashV2(state.db) !== FIXTURE_REVISION_RECEIPT_SCHEMA_PIN) throw unavailable();
      return action(head, operationalScheduleStore(state.db));
    } finally {
      if (state.db.isTransaction) state.db.exec('ROLLBACK');
    }
  };
  try {
    if ((await resolveOperationalSupervisorMode(session, context)).mode !== 'normal') throw consentDomainFailure(503);
    const head = await read((local, store) => {
      const args = authorizeOperationalCampaignRevisionFixture(state.db, state.anchor, request, Date.now());
      // Capture the canonical request before authority I/O, without replaying
      // a historical response until the remote head has been confirmed.
      campaignRevisionRequestWindowEndInTransaction(store, args);
      return local;
    });
    const observed = await state.client.observeHead({
      expectedVersion: head.version, previousPosition: head.position, previousCommitment: head.commitment,
    });
    assertOperationalSupervisorSession(session, context);
    if (observed.transport !== 'RESPONSE_RECEIVED' || observed.remoteState !== 'CONFIRMED') {
      state.recoveryRequired = true;
      throw consentDomainFailure(503);
    }
    const clock = await sampleOperationalSupervisorClock(session, context);
    const receipt = await read((current, store) => {
      if (!sameMainHead(head, current)) throw unavailable();
      const bounds = operationalRevisionFixtureClockBounds(session, context, clock);
      const {sessionNow} = fixtureCampaignRevisionClock(bounds, null);
      const args = authorizeOperationalCampaignRevisionFixture(state.db, state.anchor, request, sessionNow);
      const receipt = inspectCampaignRevisionReceiptInTransaction(store, args);
      if (!receipt.result) fixtureCampaignRevisionClock(bounds, campaignRevisionRequestWindowEndInTransaction(store, args));
      return receipt;
    });
    if (receipt.result) return receipt.result;
    decision = Object.freeze({});
    domainDecisions.set(decision, {kind: campaignRevisionFixtureKind, context, request, active: true, authorityId: receipt.authorityId, head, session, clock});
    const result = await executeMainOperation(context, session, campaignRevisionFixtureKind, {}, decision);
    return result.value;
  } catch (error) {
    if ([400, 401, 403, 404, 409].includes(error?.status)) throw error;
    throw consentDomainFailure(503);
  } finally {
    if (decision) domainDecisions.get(decision).active = false;
    state.domainBusy = false;
  }
}

export async function executeOperationalQueueRequest(context,session,input,diagnostics){
 return executeQueueRequest(context,session,input,diagnostics,null);
}

// The inspection pair has its own build entry, separate from both the normal
// queue loop and the offline write fixture. Never accept a selector over FD7.
export async function executeSelectedRevisionInspection(context,session,input,selection){
 const scope=capturePlainData(selection,['tenant','actor','campaign']);
 if(![scope.tenant,scope.actor,scope.campaign].every(validCampaignRevisionInspectId))
   throw consentDomainFailure(503);
 return executeQueueRequest(context,session,input,undefined,Object.freeze(scope));
}

async function executeQueueRequest(context,session,input,diagnostics,selection){
 const request=captureOperationalQueueRequest(input),state=contexts.get(context);
 const revisionInspect=request.operation===campaignRevisionInspectOperation;
 if(request.operation===ownerTestInspectOperation&&!state?.mainCheckpointV2)throw consentDomainFailure(503);
 if(selection){
   if(!revisionInspect || state?.config.fixture!==false || !state.mainCheckpointV2 || !state.authKey ||
       state.anchor.protocol!=='POSTA_INTAKE_MAIN_ANCHOR_V4')throw consentDomainFailure(503);
 }else if(revisionInspect&&(!state?.config.fixture||!state.mainCheckpointV2))throw consentDomainFailure(503);
 const authorize=()=>{
   const args=authorizeOperationalQueueRequest(state.db,state.anchor,request);
   if(selection){
     if(selection.tenant!==args.tenant || selection.actor!==args.actor || selection.campaign!==args.campaign)
       throw consentDomainFailure(403);
     if(!supportsStageRevisionIdentitySchemaV2(state.db))throw consentDomainFailure(503);
   }
 };
 if(!state||state.operationBusy||state.domainBusy||state.recoveryRequired)throw consentDomainFailure(503);
 state.domainBusy=true;
 let decision,replayProof,resultProof;
 try{
  assertOperationalMainCoordinatorContext(context);
  if((await resolveOperationalSupervisorMode(session,context)).mode!=='normal')throw consentDomainFailure(503);
  assertOperationalSupervisorSession(session,context);
  let head;
  state.db.exec('BEGIN');
  try{
   if(request.operation==='queue.control'&&state.mainCheckpointV2){
    head=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);assertOperationalSupervisorSession(session,context);
    replayProof=proveOperationalQueueReplay(state.db,state.mainCheckpointV2,head.snapshot,state.anchor,request,Date.now(),()=>assertOperationalSupervisorSession(session,context));
   }
   if(request.operation==='queue.result'&&state.mainCheckpointV2){
    head=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);assertOperationalSupervisorSession(session,context);
    resultProof=proveOperationalQueueResult(state.db,state.mainCheckpointV2,head.snapshot,state.anchor,request,Date.now(),()=>assertOperationalSupervisorSession(session,context));
   }
   if(!replayProof&&!resultProof){const full=await inspectFreshnessJournal(state.verifier);assertOperationalSupervisorSession(session,context);if(head&&['version','position','commitment','snapshot'].some(key=>head[key]!==full[key]))throw unavailable();head=full;authorize();}
  }
  finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
  assertOperationalSupervisorSession(session,context);
  if(remote.transport!=='RESPONSE_RECEIVED'||remote.remoteState!=='CONFIRMED'){state.recoveryRequired=true;throw consentDomainFailure(503);}
  let result;
  state.db.exec('BEGIN');
  try{
   const current=(replayProof||resultProof)?inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2):await inspectFreshnessJournal(state.verifier);assertOperationalSupervisorSession(session,context);
   if(['version','position','commitment','snapshot'].some(key=>head[key]!==current[key]))throw unavailable();
   if(replayProof){
    result={result:finishOperationalQueueReplay(replayProof,state.db,state.mainCheckpointV2,current.snapshot,state.anchor,request,Date.now(),()=>assertOperationalSupervisorSession(session,context))};
    const final=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);if(['version','position','commitment','snapshot'].some(key=>current[key]!==final[key]))throw unavailable();
   }else if(resultProof){
    result=finishOperationalQueueResult(resultProof,state.db,state.mainCheckpointV2,current.snapshot,state.anchor,request,Date.now(),()=>assertOperationalSupervisorSession(session,context));
    const final=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);if(['version','position','commitment','snapshot'].some(key=>current[key]!==final[key]))throw unavailable();
   }else {
     if(selection)authorize();
     result=inspectOperationalQueueRequest(state.db,state.anchor,request);
   }
   assertOperationalSupervisorSession(session,context);
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  assertOperationalSupervisorSession(session,context);
  if(revisionInspect||[ownerTestInspectOperation,'queue.report','queue.result'].includes(request.operation))return Object.freeze(result);
  if(result.result)return Object.freeze(result.result);
  const plan=result,args=authorizeOperationalQueueRequest(state.db,state.anchor,request);
  const kind=request.operation==='queue.control'&&request.payload.action==='resume'&&plan.mode!=='local'?'queue-resume':'queue-operation';
  let providerConfig,observation,window;
  if(kind==='queue-resume'){
   if(!diagnostics)throw consentDomainFailure(503);
   providerConfig=assertOperationalMainProviderConfig(context,diagnostics.config);
   if(!providerConfig.sendEnabled||providerConfig.providerMode!==plan.mode)throw consentDomainFailure(403);
   observation=await refreshProviderDiagnostics(diagnostics.channel);assertOperationalSupervisorSession(session,context);
   if(!observation.ready)throw consentDomainFailure(403);
   const clock=await sampleOperationalSupervisorClock(session,context);assertOperationalSupervisorSession(session,context);
   window=plan.window;assertOperationalSupervisorClock(session,context,clock,window);
   assertFreshProviderDiagnostics(diagnostics.channel,observation,providerConfig);
  }
  decision=Object.freeze({});
  domainDecisions.set(decision,{kind,context,request,plan,active:true,authorityId:queueAuthorityId(state.anchor,args,request,plan),window,channel:diagnostics?.channel,observation,providerConfig});
  const committed=await executeMainOperation(context,session,kind,{},decision);
  assertOperationalSupervisorSession(session,context);return Object.freeze(committed.value);
 }finally{closeOperationalQueueReplay(replayProof);closeOperationalQueueResult(resultProof);if(decision)domainDecisions.get(decision).active=false;state.domainBusy=false;}
}

// Fixed autonomous continuation: only an existing durable cancellation in the
// pinned tenant can select this operation. No caller supplies SQL, row or actor.
export async function executeOperationalQueueCleanupTick(context,session){
 const state=contexts.get(context);
 if(!state||state.operationBusy||state.domainBusy||state.recoveryRequired)throw unavailable();
 state.domainBusy=true;let decision;
 try{
  if((await resolveOperationalSupervisorMode(session,context)).mode!=='normal')throw unavailable();
  assertOperationalSupervisorSession(session,context);
  // An unauthenticated absence can only defer harmless cleanup. Every selected
  // row is reread under the full authenticated snapshot below before mutation.
  if(!state.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_queue_control_operations'").get()||!state.db.prepare("SELECT 1 FROM campaign_queue_control_operations WHERE tenant=? AND action='cancel' AND cleanup_done=0 LIMIT 1").get(state.anchor.tenantId))return {state:'idle'};
  state.db.exec('BEGIN');let head;
  try{head=await inspectFreshnessJournal(state.verifier);assertOperationalSupervisorSession(session,context);}
  finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
  assertOperationalSupervisorSession(session,context);
  if(remote.transport!=='RESPONSE_RECEIVED'||remote.remoteState!=='CONFIRMED'){state.recoveryRequired=true;throw unavailable();}
  state.db.exec('BEGIN');let request,args,plan;
  try{
   const current=await inspectFreshnessJournal(state.verifier);assertOperationalSupervisorSession(session,context);
   if(['version','position','commitment','snapshot'].some(key=>head[key]!==current[key]))throw unavailable();
   if(!state.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='campaign_queue_control_operations'").get())return {state:'idle'};
   const row=state.db.prepare("SELECT operation_id,actor,campaign FROM campaign_queue_control_operations WHERE tenant=? AND action='cancel' AND cleanup_done=0 ORDER BY created_at,operation_id LIMIT 1").get(state.anchor.tenantId);
   if(!row)return {state:'idle'};
   request=Object.freeze({operation:'queue.cleanup',operationId:row.operation_id,session:'',payload:Object.freeze({campaign:row.campaign})});
   args=Object.freeze({tenant:state.anchor.tenantId,actor:row.actor,campaign:row.campaign});
   plan=inspectQueueControl(state.db,args,request);
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  if(plan.result)return {state:'idle'};
  decision=Object.freeze({});
  domainDecisions.set(decision,{kind:'queue-operation',context,request,args,plan,cleanupInternal:true,active:true,authorityId:queueAuthorityId(state.anchor,args,request,plan)});
  const committed=await executeMainOperation(context,session,'queue-operation',{},decision);
  assertOperationalSupervisorSession(session,context);return {state:'cleanup',value:committed.value};
 }finally{if(decision)domainDecisions.get(decision).active=false;state.domainBusy=false;}
}

export async function executeOperationalScheduleRequest(
	context,
	session,
	input,
) {
	const request = captureOperationalScheduleRequest(input);
	const state = contexts.get(context);
	if (
		!state ||
		state.operationBusy ||
		state.domainBusy ||
		state.recoveryRequired
	)
		throw consentDomainFailure(503);
	state.domainBusy = true;
	let decision;
	try {
		assertOperationalMainCoordinatorContext(context);
		if((await resolveOperationalSupervisorMode(session,context)).mode!=="normal")throw consentDomainFailure(503);
		assertOperationalSupervisorSession(session,context);
		// Check authorization before remote work, then revalidate it after every
		// asynchronous head observation and again inside the write transaction.
		authorizeOperationalScheduleRequest(state.db, state.anchor, request);
		state.db.exec("BEGIN");
		let head;
		try {
			head = await inspectFreshnessJournal(state.verifier);
			assertOperationalSupervisorSession(session,context);
		} finally {
			if (state.db.isTransaction) state.db.exec("ROLLBACK");
		}
		const remote = await state.client.observeHead({
			expectedVersion: head.version,
			previousPosition: head.position,
			previousCommitment: head.commitment,
		});
		assertOperationalSupervisorSession(session,context);
		if (
			remote.transport !== "RESPONSE_RECEIVED" ||
			remote.remoteState !== "CONFIRMED"
		) {
			state.recoveryRequired = true;
			throw consentDomainFailure(503);
		}
		state.db.exec("BEGIN");
		try {
			const current = await inspectFreshnessJournal(state.verifier);
			assertOperationalSupervisorSession(session,context);
			if (
				["version", "position", "commitment", "snapshot"].some(
					(name) => current[name] !== head[name],
				)
			)
				throw unavailable();
		} finally {
			if (state.db.isTransaction) state.db.exec("ROLLBACK");
		}
		const { args, result } = authorizeOperationalScheduleRequest(
			state.db,
			state.anchor,
			request,
		);
		assertOperationalSupervisorSession(session,context);
		if (request.operation === "schedule.inspect" || result !== null)
			return Object.freeze(result);
		decision = Object.freeze({});
		domainDecisions.set(decision, {
			kind: "schedule-operation",
			context,
			request,
			active: true,
			authorityId: operationalScheduleAuthorityId(state.anchor, request, args),
		});
		const committed = await executeMainOperation(
			context,
			session,
			"schedule-operation",
			{},
			decision,
		);
		assertOperationalSupervisorSession(session,context);
		return Object.freeze(committed.value);
	} finally {
		if (decision) domainDecisions.get(decision).active = false;
		state.domainBusy = false;
	}
}

// One bounded automatic step, serialized with FD7 requests by the coordinator.
// V1 remains a laboratory path; production selection awaits the authenticated
// V2 migration/read-set/AC9 gates and cannot be enabled by caller configuration.
export async function executeOperationalScheduleTick(context,session,channel,inputConfig) {
  const state=contexts.get(context);
  if(!state || state.operationBusy || state.domainBusy || state.recoveryRequired) throw unavailable();
  if(!state.config.fixture) return Object.freeze({state:"activation-closed"});
  const receiptFixture=unsubscribeReceiptFixtureGateways.get(state.mainCheckpointV2)===context;
  state.domainBusy=true;
  let decision;
  try {
    // This only selects candidates. V2 proves the due range and every physical
    // row below against this authenticated root; it does not assert integrity
    // of unread business data. The private commit path keeps its full audit.
    const selectionHead=()=>state.mainCheckpointV2?inspectMainCheckpointV2IndexedHead(state.verifier):inspectFreshnessJournal(state.verifier);
    const config=assertOperationalMainProviderConfig(context,inputConfig);
    const mode=await resolveOperationalSupervisorMode(session,context);
    if(mode.mode!=="normal" || !mode.providerDiagnosticsConfigured || !config.sendEnabled) return Object.freeze({state:"gate-closed"});
    let observation=await refreshProviderDiagnostics(channel);
    if(!observation.ready) return Object.freeze({state:"provider-unavailable"});
    const clock=await sampleOperationalSupervisorClock(session,context);
    if(!clock.available) return Object.freeze({state:"clock-unavailable"});
    assertFreshProviderDiagnostics(channel,observation,config);
    state.db.exec("BEGIN");
    let head;
    try {head=await selectionHead();}
    finally {if(state.db.isTransaction)state.db.exec("ROLLBACK");}
    const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
    if(remote.transport!=="RESPONSE_RECEIVED" || remote.remoteState!=="CONFIRMED") {state.recoveryRequired=true;throw unavailable();}
    state.db.exec("BEGIN");
    let args,window,kind,authorityId,incremental,incrementalRoot,preflightDataVersion;
    try {
      const current=await selectionHead();
      if(["version","position","commitment","snapshot"].some(key=>current[key]!==head[key]))throw unavailable();
      const now=Number(BigInt(clock.clock.lowerNs)/1000000n);
      const list=()=>state.db.prepare("SELECT i.* FROM campaign_schedule_intents i WHERE i.tenant=? AND i.due_at<=? AND (? IS NULL OR i.due_at>? OR (i.due_at=? AND i.id>?)) AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='cancel') AND NOT EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=i.id) ORDER BY i.due_at,i.id LIMIT 32").all(state.anchor.tenantId,new Date(now).toISOString(),state.scheduleCursor?.due??null,state.scheduleCursor?.due??null,state.scheduleCursor?.due??null,state.scheduleCursor?.id??null);
      let candidates,receipt;
      if(state.mainCheckpointV2) {
        receipt=captureMainCheckpointV2ReadRoots(state.mainCheckpointV2,{expectedGlobalRoot:current.snapshot});
        const selectionRoots=describeMainCheckpointV2ReadRoots(state.mainCheckpointV2,receipt);
        if(!selectionRoots.indexes.some(row=>row.id==="read_schedule_validation_v1"))return Object.freeze({state:"incremental-schema-required"});
        // Earlier schemas use the legacy approval SQL baseline. Its read set
        // has not been ported, so retain the full physical audit before it runs.
        if(!selectionRoots.indexes.some(row=>row.id==="read_compact_revision_v1")) {
          const audited=await inspectFreshnessJournal(state.verifier);
          if(audited.snapshot!==current.snapshot)throw unavailable();
        }
        const due=()=>pageMainCheckpointV2DueIntents(state.mainCheckpointV2,{expectedGlobalRoot:current.snapshot,tenant:state.anchor.tenantId,
            cutoff:state.v2ScheduleCursor?.cutoff??new Date(now).toISOString(),cursor:state.v2ScheduleCursor?.token,limit:32});
        let page;
        try {page=due();}catch(error){if(!state.v2ScheduleCursor)throw error;state.v2ScheduleCursor=null;page=due();}
        if(!page.rows.length && state.v2ScheduleCursor){state.v2ScheduleCursor=null;page=due();}
        const cutoff=state.v2ScheduleCursor?.cutoff??new Date(now).toISOString();
        state.v2ScheduleCursor=page.nextCursor?{token:page.nextCursor,cutoff}:null;
        candidates=page.rows;
      } else {
        candidates=list();
        if(!candidates.length && state.scheduleCursor){state.scheduleCursor=null;candidates=list();}
      }
      if(!candidates.length)return Object.freeze({state:"idle"});
      let reason="reconciliation_required";
      for(const intent of candidates) {
        // Progress is not authorization: every new page is audited against the
        // authenticated head. A restart can safely re-enumerate from the start.
        state.scheduleCursor={due:intent.due_at,id:intent.id};
        if(state.mainCheckpointV2) {
          args={tenant:intent.tenant,intentId:intent.id,installationId:state.anchor.installationId,generationId:state.anchor.generationId,ownerEmail:state.anchor.ownerEmail,now,ready:true,sendEnabled:config.sendEnabled,providerMode:config.providerMode,appUrl:config.appUrl,sender:config.sender,remaining:observation.remaining};
          try {incremental=prepareScheduleMaterializationV2(state.db,args,{gateway:state.mainCheckpointV2,receipt,assertFence:state.check});}
          catch(error){if(error.status!==409)throw error;reason=error.reason??"approval_unavailable";continue;}
          window=incremental.window;kind=incremental.operationKind;authorityId=incremental.authorityId;incrementalRoot=current.snapshot;
          assertOperationalSupervisorClock(session,context,clock,window);break;
        }
        const stage=inspectScheduleStage(state.db,{tenant:intent.tenant,intentId:intent.id});
        if(stage && stage.state!=="building")continue;
        args={tenant:intent.tenant,intentId:intent.id,installationId:state.anchor.installationId,generationId:state.anchor.generationId,ownerEmail:state.anchor.ownerEmail,now,ready:true,sendEnabled:config.sendEnabled,providerMode:config.providerMode,appUrl:config.appUrl,sender:config.sender,remaining:observation.remaining,expectedCursor:stage?.cursor??null,expectedCount:stage?.count??0};
        let plan;
        try {plan=inspectScheduleMaterialization(state.db,args);}
        catch(error){if(error.status!==409)throw error;reason=error.reason??"approval_unavailable";continue;}
        window=Object.freeze({startsAt:plan.startsAt,endsAt:plan.endsAt});
        assertOperationalSupervisorClock(session,context,clock,window);
        kind=stage?.count===stage?.total && stage ? "schedule-publish":"schedule-stage";
        const materializationId=scheduleMaterializationIdentity(state.anchor.installationId,intent.tenant,intent.id,intent.revision,state.anchor.generationId);
        authorityId=scheduleStepAuthorityId(materializationId,kind,stage?.cursor??null);
        break;
      }
      if(!kind)return Object.freeze({state:"preflight-blocked",reason});
      if(receiptFixture){
        preflightDataVersion=state.db.prepare('PRAGMA main.data_version').get().data_version;
        if(!Number.isSafeInteger(preflightDataVersion))throw unavailable();
      }
    } finally {if(state.db.isTransaction)state.db.exec("ROLLBACK");}
    if(receiptFixture){
      // Bounded preflight can consume much of the provider observation's
      // lifetime. Refresh outside SQLite and preserve the planned quota.
      assertOperationalSupervisorSession(session,context);
      const refreshed=await refreshProviderDiagnostics(channel);
      assertOperationalSupervisorSession(session,context);
      assertFreshProviderDiagnostics(channel,refreshed,config);
      if(!Number.isSafeInteger(refreshed.remaining)||refreshed.remaining<args.remaining)throw unavailable();
      state.db.exec("BEGIN");
      try{
        if(state.db.prepare('PRAGMA main.data_version').get().data_version!==preflightDataVersion)throw unavailable();
        assertOperationalUnsubscribeReceiptFixtureGateway(state.mainCheckpointV2);
        const current=inspectMainCheckpointV2IndexedHead(state.verifier,state.mainCheckpointV2);
        if(["version","position","commitment","snapshot"].some(key=>current[key]!==head[key]))throw unavailable();
      }finally{if(state.db.isTransaction)state.db.exec("ROLLBACK");}
      observation=refreshed;
    }
    decision=Object.freeze({});
    domainDecisions.set(decision,{kind,context,active:true,authorityId,args,window,channel,observation,providerConfig:config,incremental,incrementalRoot});
    const committed=await executeMainOperation(context,session,kind,{},decision);
    return Object.freeze({state:kind,value:committed.value});
  } finally {
    if(decision)domainDecisions.get(decision).active=false;
    state.domainBusy=false;
  }
}

// The technical test is independent of the scheduler. The pinned V1 diagnostic
// has no test permission. A V2 observation still needs a separately composed
// delivery adapter and an exclusive fence covering both commits and transmission.
export async function executeOperationalOwnerTest(context,session,input,diagnostics) {
  const request = captureOwnerTestRequest(input);
  const state = contexts.get(context);
  if (!state || state.operationBusy || state.domainBusy || state.recoveryRequired) throw consentDomainFailure(503);
  state.domainBusy = true;
  const read = async action => {
    state.db.exec('BEGIN');
    try {
      const head = await inspectFreshnessJournal(state.verifier);
      assertOperationalSupervisorSession(session,context);
      return action(head);
    } finally { if (state.db.isTransaction) state.db.exec('ROLLBACK'); }
  };
  const observe = async head => {
    const remote = await state.client.observeHead({
      expectedVersion:head.version, previousPosition:head.position, previousCommitment:head.commitment,
    });
    assertOperationalSupervisorSession(session,context);
    if (remote.transport !== 'RESPONSE_RECEIVED' || remote.remoteState !== 'CONFIRMED') {
      state.recoveryRequired = true;
      throw unavailable();
    }
  };
  try {
    const mode = await resolveOperationalSupervisorMode(session,context);
    if (mode.mode !== 'normal') throw consentDomainFailure(503);
    const head = await read(local => {
      authorizeOwnerTest(state.db,state.anchor,request);
      return local;
    });
    if (!state.mainCheckpointV2 || !mode.providerDiagnosticsConfigured || !diagnostics) throw consentDomainFailure(403);
    const config = assertOperationalMainProviderConfig(context,diagnostics.config);
    if (config.testEnabled !== true || config.sendEnabled !== false) throw consentDomainFailure(403);
    if (!state.config.fixture && !isOwnerSesCoordinator(diagnostics)) throw consentDomainFailure(403);
    const provider = captureOwnerTestProvider(diagnostics.ownerTest,config);
    const channel = diagnostics.channel;
    await observe(head);
    const identity = Object.freeze({...operationalOwnerTestIdentity(session,context),hostId:provider.hostId});
    const plan = await read(current => {
      if (!sameMainHead(head,current)) throw unavailable();
      return ownerTestPlan(state.anchor,request,identity,config,inspectNewOwnerTest(state.db,state.anchor,request,config));
    });
    const diagnostic = await refreshProviderDiagnostics(channel);
    assertOperationalSupervisorSession(session,context);
    if (diagnostic.testReady !== true) throw consentDomainFailure(403);
    assertFreshOwnerTestDiagnostics(channel,diagnostic,config);
    provider.check();
    let active = true, entered = false, declined = false, receipt, work;
    const section = async fence => {
      if (!active || entered || !fence || typeof fence !== 'object') throw unavailable();
      entered = true;
      const check = () => {
        if (!active) throw unavailable();
        const proof = provider.verifySendFence(fence);
        if (typeof proof?.then === 'function') {
          Promise.resolve(proof).catch(()=>{});
          throw unavailable();
        }
        if (proof?.valid !== true || proof.held !== true || proof.generation !== config.generationId ||
            proof.hostId !== identity.hostId || proof.bootId !== identity.bootId ||
            proof.localGeneration !== identity.localGeneration) throw unavailable();
      };
      const admitted = () => {
        check();
        // The trusted guard must also attest the tenant's intake barrier under
        // this exact fence. Diagnostic readiness does not establish that.
        const allowed = provider.assertSendingAllowed(fence,config.tenantId);
        if (allowed !== false) requireSynchronousGuard(allowed, 'Envio indisponível.', false);
        check();
        return allowed;
      };
      const beforeSend = () => {
        check();
        assertFreshOwnerTestDiagnostics(channel,diagnostic,config);
      };
      const commit = async (kind,checkFence,providerId = null,notStarted = false) => {
        const decision = Object.freeze({});
        const value = {kind,context,active:true,authorityId:ownerTestAuthorityId(plan,kind),plan,checkFence,providerId,notStarted};
        domainDecisions.set(decision,value);
        try {
          const result = await executeMainOperation(context,session,kind,{},decision);
          if (result.confirmed !== true) throw unavailable();
          assertOperationalSupervisorSession(session,context);
          checkFence();
        } finally { value.active = false; }
      };
      if (!admitted()) throw unavailable();
      beforeSend();
      await commit('owner-test-prepare',beforeSend);
      const prepared = await read(local => local);
      await observe(prepared);
      const delivery = await read(local => {
        if (!sameMainHead(prepared,local)) throw unavailable();
        return ownerTestDelivery(state.db,state.anchor,plan);
      });
      beforeSend();
      let allowed = admitted();
      if (allowed) {
        try { provider.check(); }
        catch (error) {
          if (error?.status !== 403) throw error;
          allowed = false;
        }
      }
      assertOperationalSupervisorSession(session,context);
      if (!allowed) {
        // Only an explicit refusal under the original live fence can cancel.
        // A revoked session, uncertain journal or missing fence stays prepared.
        await commit('owner-test-finish',check,null,true);
        declined = true;
        return;
      }
      markOwnerTestStarted(plan,delivery);
      beforeSend();
      assertOperationalSupervisorSession(session,context);
      let providerId = null;
      try {
        const id = await provider.send(delivery, () => {
          // The private sender's challenge can arrive asynchronously. Recheck
          // the original observation and fence before handing over the job.
          check();
          assertOperationalSupervisorSession(session,context);
          state.db.exec('BEGIN');
          try { assertOwnerTestCurrent(state.db,state.anchor,plan); }
          finally { if (state.db.isTransaction) state.db.exec('ROLLBACK'); }
          if (!admitted()) throw unavailable();
          beforeSend();
          assertOperationalSupervisorSession(session,context);
          return true;
        });
        if (typeof id === 'string' && /^[\x21-\x7e]{1,200}$/.test(id)) providerId = id;
      } catch { /* An exception after handoff cannot establish non-delivery. */ }
      check();
      await commit('owner-test-finish',check,providerId);
      if (!providerId) throw unavailable();
      const result = await read(() => ownerTestReceipt(state.db,state.anchor,plan,providerId));
      check();
      receipt = result;
    };
    try {
      await provider.withSendFence(fence => {
        if (work || !active) {
          active = false;
          throw unavailable();
        }
        work = Promise.resolve().then(() => section(fence));
        work.catch(() => {});
        return work;
      },config.tenantId);
      if (!active || (!receipt && !declined)) throw unavailable();
    } catch {
      throw consentDomainFailure(503);
    } finally {
      active = false;
      await work?.catch(() => {});
    }
    if (declined) throw consentDomainFailure(403);
    return receipt;
  } finally { state.domainBusy = false; }
}
