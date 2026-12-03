import {captureOperationalAuthRequest,readOperationalLoginCandidate,verifyOperationalLoginPassword,discardOperationalAuthPassword,inspectOperationalAuthRequest,operationalAuthAuthorityId,newOperationalSessionMaterial,applyOperationalAuthRequest} from './operational-auth-domain.mjs';
import { prepareScheduleMaterializationV2, applyScheduleMaterializationV2 } from "./schedule-materialization-v2.mjs";
import { captureMainCheckpointV2ReadRoots, describeMainCheckpointV2ReadRoots, pageMainCheckpointV2DueIntents } from "./main-checkpoint-v2-gateway.mjs";
import { stageScheduleBatch, publishScheduleStage, inspectScheduleMaterialization, inspectScheduleStage, scheduleMaterializationIdentity, scheduleStepAuthorityId } from "../campaign-schedule-staging.mjs";
import { refreshProviderDiagnostics, assertFreshProviderDiagnostics } from "./operational-provider-diagnostics-channel.mjs";
import { resolveOperationalSupervisorMode, sampleOperationalSupervisorClock, assertOperationalSupervisorClock } from "./operational-supervisor-scope.mjs";
import { captureProviderDiagnosticsConfig } from "./provider-diagnostics-contract.mjs";
import { captureOperationalScheduleRequest, authorizeOperationalScheduleRequest, operationalScheduleAuthorityId, applyOperationalScheduleRequest } from "./operational-schedule-domain.mjs";
import { createOperationalMainCommitExecutor } from "./async-commit-executor-engine.mjs";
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
import { parseMainCheckpointV2Anchor, assertMainCheckpointV2AnchorBinding } from "./main-checkpoint-v2-anchor.mjs";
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
 if (parsed.protocol === "POSTA_INTAKE_MAIN_ANCHOR_V3") {
  const anchor = parseMainCheckpointV2Anchor(bytes);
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
	let db, verifier, key, mainCheckpointV2, migrationSource;
	let context;
    let lineageRecoveryRequired = false;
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
        if (anchor.protocol === "POSTA_INTAKE_MAIN_ANCHOR_V3") {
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
        db.exec("BEGIN");
		let head;
		try {
			head = await inspectFreshnessJournal(verifier);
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
                if(!last || BigInt(last.version)<2n || BigInt(last.position)<1n ||
                    last.position!==head.position || last.version!==head.version || last.commitment!==head.commitment || last.snapshot!==head.snapshot ||
                    last.operation_type.startsWith("cancel-")) throw unavailable();
                const causal={operationId:last.operation_id,operationType:last.operation_type,
                    expectedVersion:String(BigInt(last.version)-2n),previousPosition:String(BigInt(last.position)-1n),
                    previousCommitment:last.prior_commitment,position:last.position,nextCommitment:last.commitment};
                finalized=await client.observeFinalizationPrepared(causal);
                if(finalized.transport!=="RESPONSE_RECEIVED" || finalized.remoteState!=="PREPARED") throw unavailable();
                lineageRecoveryRequired=true;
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
						["POSTA_INTAKE_MAIN_ANCHOR_V2","POSTA_INTAKE_MAIN_ANCHOR_V3"].includes(anchor.protocol),
					writeScopeAvailable: false,
					admission: false,
					send: false,
					productionReady: false,
				});
			},
			close,
		});
		contexts.set(context, {
			db,
			verifier,
            mainCheckpointV2,
            lineageRecoveryRequired,
			key,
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

export function assertOperationalMainProviderConfig(context, input) {
  const identity = assertOperationalMainCoordinatorContext(context);
  const config = captureProviderDiagnosticsConfig(input);
  const state = contexts.get(context);
  if (!["POSTA_INTAKE_MAIN_ANCHOR_V2","POSTA_INTAKE_MAIN_ANCHOR_V3"].includes(state.anchor.protocol) || config.ownerEmail !== state.anchor.ownerEmail ||
      ["installationId", "generationId", "epochId", "tenantId"].some((key) => config[key] !== identity[key])) throw unavailable();
  return config;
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
		(state.domainBusy && !decision) ||
		(state.recoveryRequired && ["consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish"].includes(operationKind))
	)
		throw unavailable();
	const input =
		operationKind === "consent-grant"
			? exact(payload, ["contact", "purpose", "actor", "evidence"])
			: exact(payload, []);
	assertOperationalMainCoordinatorContext(context);
	state.operationBusy = true;
	let executor;
	try {
        if(state.lineageRecoveryRequired && (await resolveOperationalSupervisorMode(session,context)).mode!=="recovery") throw unavailable();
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
			state.updateHead(await inspectFreshnessJournal(state.verifier));
		} finally {
			if (state.db.isTransaction) state.db.exec("ROLLBACK");
		}
		assertOperationalSupervisorScope(scope, context, operationKind);
		await endOperationalSupervisorScope(scope, context);
		state.check();
		if (!["consent-grant", "auth-session", "schedule-operation", "schedule-stage", "schedule-publish"].includes(operationKind)) context.close();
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
	if (value.window) assertFreshProviderDiagnostics(value.channel, value.observation, value.providerConfig);
	return Object.freeze({ operationId: value.authorityId, ...(value.window ? {window:value.window} : {}) });
}

// Only the original private decision can select a mutation. The executor
// supplies its short-lived statement capability, never a connection handle.
export function applyOperationalConsentDecision(context, decision, tx) {
	const value = domainDecisions.get(decision);
	assertOperationalConsentDecision(context, decision, value?.kind);
	const state = contexts.get(context);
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
	if (value.kind === "auth-session") return applyOperationalAuthRequest(tx,state.anchor,value.request,value.candidate,value.sessionMaterial);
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
 let request=captureOperationalAuthRequest(input),candidate,decision;
 const state=contexts.get(context);
 if(!state||state.operationBusy||state.domainBusy||state.recoveryRequired)throw consentDomainFailure(503);
 state.domainBusy=true;
 try{
  assertOperationalMainCoordinatorContext(context);
  if((await resolveOperationalSupervisorMode(session,context)).mode!=='normal')throw consentDomainFailure(503);
  let head;
  state.db.exec('BEGIN');
  try{
   head=await inspectFreshnessJournal(state.verifier);
   if(request.operation==='auth.login')candidate=readOperationalLoginCandidate(state.db,state.anchor,request);
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  if(request.operation==='auth.login'){
   if(state.db.isTransaction)throw unavailable();
   const verified=await verifyOperationalLoginPassword(request,candidate);
   request=discardOperationalAuthPassword(request);
   if(!verified)throw consentDomainFailure(401);
  }
  assertOperationalMainCoordinatorContext(context);
  const remote=await state.client.observeHead({expectedVersion:head.version,previousPosition:head.position,previousCommitment:head.commitment});
  assertOperationalMainCoordinatorContext(context);
  if(remote.transport!=='RESPONSE_RECEIVED'||remote.remoteState!=='CONFIRMED'){state.recoveryRequired=true;throw consentDomainFailure(503);}
  let result;
  state.db.exec('BEGIN');
  try{
   const current=await inspectFreshnessJournal(state.verifier);
   if(['version','position','commitment','snapshot'].some(name=>current[name]!==head[name]))throw unavailable();
   result=inspectOperationalAuthRequest(state.db,state.anchor,request,candidate);
  }finally{if(state.db.isTransaction)state.db.exec('ROLLBACK');}
  if(result!==null)return result;
  decision=Object.freeze({});
  domainDecisions.set(decision,{kind:'auth-session',context,request,candidate,active:true,authorityId:operationalAuthAuthorityId(state.anchor,request),sessionMaterial:request.operation==='auth.login'?newOperationalSessionMaterial():null});
  const committed=await executeMainOperation(context,session,'auth-session',{},decision);
  return Object.freeze(committed.value);
 }finally{
  if(decision)domainDecisions.get(decision).active=false;
  candidate?.password_bytes.fill(0);state.domainBusy=false;
 }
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
		// Check authorization before remote work, then revalidate it after every
		// asynchronous head observation and again inside the write transaction.
		authorizeOperationalScheduleRequest(state.db, state.anchor, request);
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
		const { args, result } = authorizeOperationalScheduleRequest(
			state.db,
			state.anchor,
			request,
		);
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
    const observation=await refreshProviderDiagnostics(channel);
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
    let args,window,kind,authorityId,incremental,incrementalRoot;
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
    } finally {if(state.db.isTransaction)state.db.exec("ROLLBACK");}
    decision=Object.freeze({});
    domainDecisions.set(decision,{kind,context,active:true,authorityId,args,window,channel,observation,providerConfig:config,incremental,incrementalRoot});
    const committed=await executeMainOperation(context,session,kind,{},decision);
    return Object.freeze({state:kind,value:committed.value});
  } finally {
    if(decision)domainDecisions.get(decision).active=false;
    state.domainBusy=false;
  }
}
