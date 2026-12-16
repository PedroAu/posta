// Materialize one internally consistent synthetic V2 composition for the
// disposable, network-none systemd fixture.  This is fixture infrastructure,
// not an authority or a production bootstrap path.
import {
	createHash,
	randomBytes,
	X509Certificate,
} from "node:crypto";
import { execFileSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	chownSync,
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { hashPasswordCredential } from "../../server/password-credential.mjs";
import { AUTH_SESSION_SCHEMA_SQL, AUTH_FINGERPRINT_SCHEMA_SQL } from "../../server/auth-session-schema.mjs";
import { computeMainCommitment } from "../../server/intake/main-checkpoint.mjs";
import { CONSENT_LEDGER_SCHEMA_SQL } from "../../server/consent-ledger.mjs";
import { FRESHNESS_JOURNAL_SCHEMA } from "../../server/intake/journal-schema.mjs";
import {
	computeOperationalOrderedSpoolCommitmentV2,
	prepareOperationalOrderedSpoolCheckpointV2ContextFixture,
} from "../../server/intake/spool-checkpoint.mjs";
import { initializeManagedSpoolSchema } from "../../server/intake/spool-schema.mjs";
import { initializeCandidateReceiptOrder } from "../../server/intake/spool-sequence-candidate.mjs";
import {
	createOperationalV2AuthorityFixture,
	operationalV2AuthorityFixtureIdentity,
} from "./operational-v2-authority-fixture.mjs";
import { createOperationalV2SystemdWitnessBackend } from "./operational-v2-systemd-witness-backend.mjs";
import { prepareSystemdCheckpointV3Fixture } from "./operational-v3-systemd-migration-fixture.mjs";
import { createOperationalV2SystemdAuthorityBackend } from "./operational-v2-systemd-authority-backend.mjs";

const unavailable = () => new Error("operational v2 systemd composition material unavailable");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const canonicalValue = (value) => {
	if (Array.isArray(value)) return value.map(canonicalValue);
	if (value && typeof value === "object")
		return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])]));
	return value;
};
const canonical = (value) => Buffer.from(`${JSON.stringify(canonicalValue(value))}\n`);
const fixedIdentity = Object.freeze({
	coordinatorUid: 23101,
	coordinatorGid: 23101,
	observerUid: 23102,
	observerGid: 23102,
	mainDialerUid: 23103,
	mainDialerGid: 23103,
	dlqDialerUid: 23104,
	dlqDialerGid: 23104,
	dispatcherUid: 23105,
	dispatcherGid: 23105,
});
const fixedEndpoints = Object.freeze({
	main: Object.freeze({ bindAddress: "93.184.216.34", port: 443 }),
	dlq: Object.freeze({ bindAddress: "93.184.216.35", port: 443 }),
});
const intake = "/etc/posta/intake";
const workspace = "/workspace";
const witnessDirectory = "/tmp/posta-v2-witness-systemd-composition";
const dispatchRoot = "/opt/posta/releases/authority-v2-dispatch-v1";
const nodeSource = "/fixture-deps/node";

function requireContext() {
	if (
		process.platform !== "linux" || process.getuid?.() !== 0 ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME !== "posta-systemd-composition-materializer" ||
		process.env.POSTA_FIXTURE_NETWORK_NONE !== "1" ||
		process.env.POSTA_SYSTEMD_COMPOSITION_MATERIALIZER !== "1" ||
		process.argv.length !== 2
	) throw unavailable();
}

function requireOptions(options) {
	if (!options || typeof options !== "object" || Array.isArray(options)) throw unavailable();
	if (JSON.stringify(options.identity) !== JSON.stringify(fixedIdentity)) throw unavailable();
	for (const kind of ["main", "dlq"])
		if (JSON.stringify(options[kind]) !== JSON.stringify(fixedEndpoints[kind])) throw unavailable();
	return options;
}

function ensureDirectory(path, mode, uid = 0, gid = 0) {
	mkdirSync(path, { recursive: true, mode });
	chownSync(path, uid, gid);
	chmodSync(path, mode);
}

function stableFile(path, bytes, mode = 0o400) {
	const payload = Buffer.from(bytes);
	ensureDirectory(dirname(path), 0o755);
	try {
		writeFileSync(path, payload, { flag: "wx", mode });
		chownSync(path, 0, 0);
		chmodSync(path, mode);
	} catch (error) {
		if (error?.code !== "EEXIST") throw error;
		const info = lstatSync(path);
		if (!info.isFile() || info.uid !== 0 || info.gid !== 0 || info.nlink !== 1 || (info.mode & 0o7777) !== mode || !readFileSync(path).equals(payload))
			throw unavailable();
	}
	const descriptor = openSync(path, "r");
	try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function installExecutableSource(source, target, mode) {
	const bytes = readFileSync(source);
	stableFile(target, bytes, mode);
	return sha256(bytes);
}

function dispatchPki(directory) {
	ensureDirectory(directory, 0o700);
	const key = join(directory, "client-key.pem");
	const cert = join(directory, "client-cert.pem");
	try {
		execFileSync("openssl", [
			"req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
			"-keyout", key, "-out", cert, "-subj", "/CN=posta-v2-dispatch-fixture",
			"-addext", "subjectAltName=DNS:authority-v2.example.com",
		], { stdio: "ignore" });
		const keyBytes = readFileSync(key);
		const certBytes = readFileSync(cert);
		return Object.freeze({
			keyBytes,
			certBytes,
			certificateSha256: sha256(new X509Certificate(certBytes).raw),
		});
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

function bundleTransport(target) {
	ensureDirectory(dirname(target), 0o755);
	const temporary = `${target}.tmp-${process.pid}`;
	execFileSync("/workspace/node_modules/esbuild/bin/esbuild", [
		`${workspace}/scripts/posta-authority-v2-transport.mjs`,
		"--bundle", "--platform=node", "--target=node22", "--format=esm",
		"--packages=bundle", "--legal-comments=none", "--minify-syntax",
		"--log-level=error", `--outfile=${temporary}`,
	], { stdio: "ignore" });
	const bytes = readFileSync(temporary);
	rmSync(temporary, { force: true });
	stableFile(target, bytes, 0o444);
	return sha256(bytes);
}

function trustedNodeDigest(target) {
	const digest = installExecutableSource(nodeSource, target, 0o555);
	const trust = JSON.parse(readFileSync(`${intake}/posta-node22-runtime-trust.json`, "ascii"));
	if (
		!trust || trust.version !== 1 || trust.protocol !== "POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1" ||
		trust.major !== 22 || !Array.isArray(trust.sha256) || !trust.sha256.includes(digest)
	) throw unavailable();
	return digest;
}

async function writeMain(fixtureIdentity) {
 const ownerStatus = process.env.POSTA_SYSTEMD_OWNER_STATUS_FIXTURE === '1';
 const mainBytes = ownerStatus ? 2_000_000 : 100000;
 const checkpointV3 = process.env.POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE === "1";
 const domainApi = process.env.POSTA_SYSTEMD_APPLICATION_FIXTURE === '1';
 const path = "/var/lib/posta-intake-coordinator/main.sqlite";
 const key = randomBytes(32);
 const identity = { installationId: fixtureIdentity.installationId, storeId: "main",
  generationId: checkpointV3 ? "generation-old" : fixtureIdentity.generationId, epochId: checkpointV3 ? "epoch-old" : fixtureIdentity.epochId, policyVersion: "fixture-policy-v2" };
 const database = new DatabaseSync(path);
 chmodSync(path, 0o600);
 chownSync(path, fixedIdentity.coordinatorUid, fixedIdentity.coordinatorGid);
 try {
  if (ownerStatus) {
   if (!domainApi || !checkpointV3 || process.env.POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE!=='1') throw unavailable();
   const {prepareOwnerHistory} = await import('./operational-v4-owner-history.mjs');
   await prepareOwnerHistory(database,path,identity);
   database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
     ${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log}; BEGIN`);
  } else if (domainApi) {
   database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
    CREATE TABLE users(id TEXT,tenant TEXT,email TEXT,name TEXT,password TEXT);
    CREATE TABLE tenants(id TEXT,demo INTEGER,name TEXT,settings TEXT);
    CREATE TABLE sessions(token TEXT,user TEXT,expires INTEGER);
    CREATE TABLE jobs(id TEXT);
    CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
    CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT);
    ${CONSENT_LEDGER_SCHEMA_SQL};
    ${process.env.POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE === "1" ? AUTH_SESSION_SCHEMA_SQL + AUTH_FINGERPRINT_SCHEMA_SQL : ""};
    INSERT INTO tenants VALUES('tenant',0,'fixture','{}');
    INSERT INTO users VALUES('actor','tenant','owner@example.invalid','Owner','fixture-password');
    INSERT INTO sessions VALUES('fixture-session','actor',9999999999999);
    INSERT INTO contacts VALUES('c','tenant','person@example.invalid','subscribed',1);
    ${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log}; BEGIN`);
  } else {
  database.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
   CREATE TABLE users(id TEXT,tenant TEXT);
   CREATE TABLE jobs(id TEXT);
   CREATE TABLE intake_replay_applied(installation TEXT,intent_id TEXT);
   CREATE TABLE contacts(id TEXT,tenant TEXT,email TEXT,status TEXT,consent INTEGER);
   CREATE TABLE suppressions(tenant TEXT,email TEXT,created TEXT);
   CREATE TABLE intake_subscription_epochs(tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,current INTEGER,PRIMARY KEY(tenant,contact,epoch_id,purpose_id));
   CREATE UNIQUE INDEX current_purpose ON intake_subscription_epochs(tenant,contact,purpose_id) WHERE current=1;
   CREATE TABLE intake_consent_audit(id TEXT PRIMARY KEY,tenant TEXT,contact TEXT,epoch_id TEXT,purpose_id TEXT,actor TEXT,action TEXT,evidence TEXT,created TEXT);
   INSERT INTO users VALUES('actor','tenant');
   INSERT INTO contacts VALUES('c','tenant','person@example.invalid','subscribed',1);
   ${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log}; BEGIN`);
  }
  if (process.env.POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE === '1') { database.exec('ROLLBACK'); database.prepare('UPDATE users SET password=? WHERE id=?').run(hashPasswordCredential('senha-sintetica-de-teste'),'actor'); database.exec('BEGIN'); }
  const snapshot = computeMainCommitment({db: database, ...identity, integrityKey: key, assertFence: () => true, maxRows: 1000, maxBytes: mainBytes}).commitment;
  database.exec("ROLLBACK");
  const genesis = { position: "0", version: checkpointV3 ? "41" : "42", commitment: "3".repeat(64), snapshot };
  database.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(genesis.position,genesis.version,genesis.commitment,snapshot);
  database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  if (checkpointV3) database.exec("PRAGMA journal_mode=DELETE");
  const info = statSync(path, {bigint: true});
  const anchor = {protocol: domainApi ? "POSTA_INTAKE_MAIN_ANCHOR_V2" : "POSTA_INTAKE_MAIN_ANCHOR_V1",
   ...(domainApi ? {ownerEmail:'owner@example.invalid'} : {}), ...identity, tenantId: "tenant", mainPath: path,
   mainDev: String(info.dev), mainIno: String(info.ino), integrityKeySha256: sha256(key), genesis,
   maxRows: 1000, maxBytes: mainBytes, maxJournalEntries: 1000};
  const bytes = canonical(anchor);
  stableFile(`${intake}/posta-intake-main-anchor.json`, bytes);
  stableFile(`${intake}/posta-intake-main-anchor.sha256`, Buffer.from(`${sha256(bytes)}\n`), 0o444);
  stableFile(`${intake}/posta-intake-main-integrity-key`, key);
  return Object.freeze({anchor,genesis,path});
 } finally { database.close(); key.fill(0); }
}

function writeSpool(fixtureIdentity) {
	const directory = "/var/lib/posta-intake-coordinator";
	const path = `${directory}/spool.sqlite`;
	ensureDirectory(directory, 0o700, fixedIdentity.coordinatorUid, fixedIdentity.coordinatorGid);
	const keys = Object.freeze({
		integrity: randomBytes(32), payload: randomBytes(32), reference: randomBytes(32),
	});
	const identity = Object.freeze({
		installationId: fixtureIdentity.installationId,
		tenantId: "fixture-tenant",
		storeId: "spool",
		generationId: fixtureIdentity.generationId,
		epochId: fixtureIdentity.epochId,
		policyVersion: "fixture-policy-v2",
	});
	const database = new DatabaseSync(path);
	chmodSync(path, 0o600);
	chownSync(path, fixedIdentity.coordinatorUid, fixedIdentity.coordinatorGid);
	database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; BEGIN IMMEDIATE");
	initializeManagedSpoolSchema(database);
	initializeCandidateReceiptOrder(database);
	database.exec("COMMIT");
	database.exec(`${FRESHNESS_JOURNAL_SCHEMA.head};${FRESHNESS_JOURNAL_SCHEMA.log};`);
	database.exec("BEGIN");
	const savedEnvironment = {
		nodeEnv: process.env.NODE_ENV,
		testSlice: process.env.POSTA_TEST_SLICE,
		lambda: process.env.AWS_LAMBDA_FUNCTION_NAME,
	};
	let checkpoint;
	try {
		process.env.NODE_ENV = "test";
		process.env.POSTA_TEST_SLICE = "1";
		delete process.env.AWS_LAMBDA_FUNCTION_NAME;
		checkpoint = computeOperationalOrderedSpoolCommitmentV2(
			prepareOperationalOrderedSpoolCheckpointV2ContextFixture({
				db: database,
				installationId: identity.installationId,
				storeId: identity.storeId,
				generationId: identity.generationId,
				epochId: identity.epochId,
				policyVersion: identity.policyVersion,
				integrityKey: keys.integrity,
				assertFence: () => true,
				maxRows: 100,
				maxBytes: 100_000,
			}),
		);
	} finally {
		process.env.NODE_ENV = savedEnvironment.nodeEnv;
		if (savedEnvironment.testSlice === undefined) delete process.env.POSTA_TEST_SLICE;
		else process.env.POSTA_TEST_SLICE = savedEnvironment.testSlice;
		process.env.AWS_LAMBDA_FUNCTION_NAME = savedEnvironment.lambda;
	}
	database.exec("ROLLBACK");
	const genesis = Object.freeze({
		position: "0",
		version: "42",
		commitment: "3".repeat(64),
		snapshot: checkpoint.commitment,
	});
	database.prepare("INSERT INTO posta_freshness_head VALUES(1,?,?,?,?)").run(
		genesis.position, genesis.version, genesis.commitment, genesis.snapshot,
	);
	database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	database.close();
	const stat = statSync(path, { bigint: true });
	const anchor = {
		protocol: "POSTA_OPERATIONAL_WRITABLE_COORDINATOR_CONTEXT_V1",
		...identity,
		createdAt: "2026-12-02T12:00:00.000Z",
		spoolPath: path,
		spoolDev: String(stat.dev),
		spoolIno: String(stat.ino),
		integrityKeySha256: sha256(keys.integrity),
		payloadKeySha256: sha256(keys.payload),
		referenceKeySha256: sha256(keys.reference),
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
	stableFile(`${intake}/posta-intake-spool-anchor.json`, Buffer.from(`${JSON.stringify(anchor)}\n`));
	for (const [kind, bytes] of Object.entries(keys))
		stableFile(`${intake}/posta-intake-spool-${kind}-key`, bytes);
	return Object.freeze({ anchor, genesis, path });
}

function encryptCredential(kind, secret) {
	const name = `posta-witness-${kind}-client-secret`;
	const source = join(witnessDirectory, `.${name}.plaintext`);
	const target = `${intake}/${name}.cred`;
	writeFileSync(source, secret, { flag: "wx", mode: 0o400 });
	try {
		execFileSync("systemd-creds", ["encrypt", `--name=${name}`, source, target], { stdio: "ignore" });
		chownSync(target, 0, 0);
		chmodSync(target, 0o400);
		const clear = execFileSync("systemd-creds", ["decrypt", `--name=${name}`, target, "-"], { stdio: ["ignore", "pipe", "ignore"] });
		if (!clear.equals(secret)) throw unavailable();
	} finally {
		rmSync(source, { force: true });
	}
}

function writeHosts(endpoints) {
	const lines = ["", `${endpoints.main.bindAddress} ${endpoints.main.hostname}`, `${endpoints.dlq.bindAddress} ${endpoints.dlq.hostname}`, "93.184.216.36 authority-v2.example.com", ""].join("\n");
	appendFileSync("/etc/hosts", lines, { encoding: "ascii" });
}

function dispatchMaterials(authority, pki, transportSha256, nodeRuntimeSha256) {
	const handover = authority.verifiedHandover.payload;
	const identity = {
		installationId: handover.installationId,
		storeId: handover.storeId,
		generationId: handover.newGenerationId,
		epochId: handover.newEpochId,
		rootVersion: handover.newRootVersion,
		generationRecordSha256: handover.newGenerationRecordSha256,
	};
	const unixConfig = {
		protocol: "POSTA_AUTHORITY_V2_DISPATCH_UNIX_V1",
		installationId: identity.installationId,
		storeId: identity.storeId,
		generationId: identity.generationId,
		epochId: identity.epochId,
		coordinatorUid: fixedIdentity.coordinatorUid,
		dispatcherUid: fixedIdentity.dispatcherUid,
		socketPath: "/run/posta-authority-v2-dispatch/control.sock",
	};
	const anchor = {
		protocol: "POSTA_AUTHORITY_V2_DISPATCH_ANCHOR_V2",
		...identity,
		tableId: handover.table.tableId,
		handoverDigest: authority.verifiedHandover.digest,
		mainWitnessDigest: handover.newMainWitnessDigest,
		dlqWitnessDigest: handover.newDlqWitnessDigest,
		certificateSha256: pki.certificateSha256,
		transportSha256,
		nodeRuntimeSha256,
	};
	const config = {
		origin: "https://authority-v2.example.com",
		apiId: authority.identity.apiId,
		timeoutMs: 5_000,
		identity,
		certificateSha256: pki.certificateSha256,
	};
	stableFile(`${intake}/posta-authority-v2-dispatch-unix-config.json`, canonical(unixConfig));
	stableFile(`${intake}/posta-authority-v2-dispatch-anchor.json`, canonical(anchor));
	stableFile(`${intake}/posta-authority-v2-dispatch-ledger-key`, randomBytes(32));
	stableFile(`${intake}/posta-authority-v2-transport-config.json`, canonical(config));
	stableFile(`${intake}/posta-authority-v2-client-key.pem`, pki.keyBytes);
	stableFile(`${intake}/posta-authority-v2-client-certificate.pem`, pki.certBytes);
	stableFile(`${intake}/posta-authority-v2-server-ca.pem`, pki.certBytes);
	return Object.freeze({ anchor, unixConfig });
}

function writeHashPins() {
	for (const [name, source] of [
		["posta-coordinator-launcher-sha256", `${workspace}/scripts/posta_intake_coordinator_openat.py`],
		["posta-intake-peer-sha256", `${workspace}/scripts/posta-intake-peer.py`],
		["posta-domain-peer-sha256", `${workspace}/scripts/posta_operational_domain_peer.py`],
		["posta-authority-v2-dispatch-unix-peer-sha256", `${workspace}/scripts/posta-authority-v2-dispatch-unix-peer.py`],
		["posta-witness-observe-peer-sha256", `${workspace}/scripts/posta-witness-observe-peer.py`],
		["posta-witness-observe-unix-sha256", `${workspace}/scripts/posta-witness-observe-unix.py`],
	]) stableFile(`${intake}/${name}`, Buffer.from(sha256(readFileSync(source))));
}

function writeObserverAndCoordinator(backend) {
	for (const [name, bytes] of Object.entries(backend.coordinator.files)) {
		if (
			name.startsWith("posta-authority-v2-dispatch-") ||
			name.startsWith("posta-authority-v2-client-") ||
			name === "posta-authority-v2-server-ca.pem"
		) continue;
		const mode = name.endsWith("anchor.sha256") ? 0o444 : 0o400;
		stableFile(`${intake}/${name}`, bytes, mode);
	}
	const observer = backend.observer.files;
	stableFile(`${intake}/posta-witness-observe-unix-config.json`, observer.unixConfig);
	stableFile(`${intake}/posta-witness-observe-unix-sha256`, Buffer.from(sha256(readFileSync(`${workspace}/scripts/posta-witness-observe-unix.py`))));
	stableFile(`${intake}/posta-witness-observe-backend.json`, observer.backend);
	for (const kind of ["main", "dlq"]) {
		const prefix = kind === "main" ? "main" : "dlq";
		for (const [key, suffix] of [["Plan", "plan.json"], ["Pins", "pins.json"], ["Ca", "ca.pem"], ["ClientId", "client-id"]])
			stableFile(`${intake}/posta-witness-${kind}-${suffix}`, observer[`${prefix}${key}`]);
		encryptCredential(kind, observer[`${prefix}ClientSecret`]);
	}
}

function guardConfigs(endpoints) {
	for (const kind of ["main", "dlq"])
		stableFile(`${intake}/posta-witness-egress-${kind}.json`, canonical({
			version: 1,
			fqdn: endpoints[kind].hostname,
			port: 443,
			refreshSeconds: 30,
			elementTtlSeconds: 120,
		}), 0o444);
}

function preflight(paths) {
	for (const [path, mode] of paths) {
		const info = lstatSync(path);
		if (!info.isFile() || info.uid !== 0 || info.gid !== 0 || info.nlink !== 1 || (info.mode & 0o7777) !== mode || info.size <= 0)
			throw unavailable();
	}
	return paths.length;
}

export async function createOperationalV2SystemdCompositionMaterializer(options) {
	requireContext();
	requireOptions(options);
	ensureDirectory(intake, 0o755);
	ensureDirectory(witnessDirectory, 0o700);
	const pki = dispatchPki("/tmp/posta-v2-dispatch-systemd-composition");
	const nodeRuntimeSha256 = trustedNodeDigest(`${dispatchRoot}/bin/node`);
	const transportSha256 = bundleTransport(`${dispatchRoot}/app/transport.mjs`);
	writeSpool(operationalV2AuthorityFixtureIdentity);
	let main = await writeMain(operationalV2AuthorityFixtureIdentity);
 const checkpointV3 = process.env.POSTA_SYSTEMD_CHECKPOINT_V3_FIXTURE === "1";
 const migration = checkpointV3 ? await prepareSystemdCheckpointV3Fixture(main, operationalV2AuthorityFixtureIdentity, pki.certificateSha256) : null;
 if (migration) main = migration.main;
	const authority = migration?.authority ?? await createOperationalV2AuthorityFixture({
		certificateSha256: pki.certificateSha256,
		handoverOverrides: { newGenesis: main.genesis },
	});
	if (JSON.stringify(authority.verifiedHandover.payload.newGenesis) !== JSON.stringify(main.genesis))
		throw unavailable();
	const endpoints = Object.fromEntries(["main", "dlq"].map((kind) => [kind, {
		...fixedEndpoints[kind],
		hostname: new URL(authority.environment[`${kind}WitnessEndpoint`]).hostname,
	}]));
	const backend = await createOperationalV2SystemdWitnessBackend({
		authority,
		directory: witnessDirectory,
		identity: fixedIdentity,
		main: endpoints.main,
		dlq: endpoints.dlq,
		nodeRuntimeSha256,
		transportSha256,
	});
	for (const name of ["posta-authority-v2-dispatch-unix-service.py", "posta-authority-v2-dispatch-openat.py"])
		installExecutableSource(`${workspace}/scripts/${name}`, `/opt/posta/libexec/${name}`, 0o444);
	writeObserverAndCoordinator(backend);
	writeHashPins();
	const dispatch = dispatchMaterials(authority, pki, transportSha256, nodeRuntimeSha256);
	guardConfigs(endpoints);
	writeHosts(endpoints);
	const required = [
		...Object.keys(backend.coordinator.files).filter((name) => !(
			name.startsWith("posta-authority-v2-dispatch-") ||
			name.startsWith("posta-authority-v2-client-") ||
			name === "posta-authority-v2-server-ca.pem"
		)).map((name) => [`${intake}/${name}`, name.endsWith("anchor.sha256") ? 0o444 : 0o400]),
		...[
			"posta-intake-main-anchor.json", "posta-intake-main-integrity-key",
			"posta-intake-spool-anchor.json", "posta-intake-spool-integrity-key", "posta-intake-spool-payload-key", "posta-intake-spool-reference-key",
			"posta-authority-v2-dispatch-unix-config.json", "posta-authority-v2-dispatch-unix-peer-sha256", "posta-witness-observe-peer-sha256", "posta-witness-observe-unix-sha256",
			"posta-witness-observe-unix-config.json", "posta-witness-observe-backend.json",
			"posta-witness-main-plan.json", "posta-witness-main-pins.json", "posta-witness-main-ca.pem", "posta-witness-main-client-id", "posta-witness-main-client-secret.cred",
			"posta-witness-dlq-plan.json", "posta-witness-dlq-pins.json", "posta-witness-dlq-ca.pem", "posta-witness-dlq-client-id", "posta-witness-dlq-client-secret.cred",
			"posta-authority-v2-dispatch-anchor.json", "posta-authority-v2-dispatch-ledger-key", "posta-authority-v2-transport-config.json",
			"posta-authority-v2-client-key.pem", "posta-authority-v2-client-certificate.pem", "posta-authority-v2-server-ca.pem",
		].map((name) => [`${intake}/${name}`, 0o400]),
		[`${intake}/posta-intake-main-anchor.sha256`, 0o444],
		[`${intake}/posta-witness-egress-main.json`, 0o444],
		[`${intake}/posta-witness-egress-dlq.json`, 0o444],
		[`${intake}/posta-node22-runtime-trust.json`, 0o444],
		[`${dispatchRoot}/bin/node`, 0o555],
		[`${dispatchRoot}/app/transport.mjs`, 0o444],
		["/opt/posta/libexec/posta-authority-v2-dispatch-unix-service.py", 0o444],
		["/opt/posta/libexec/posta-authority-v2-dispatch-openat.py", 0o444],
	];
	const credentialCount = preflight(required);
	await backend.start();
	const authorityBackend = await createOperationalV2SystemdAuthorityBackend({
		authority, pki, host: "93.184.216.36", port: 443,
		dropFirstConfirmationResponse: process.env.POSTA_SYSTEMD_RECOVERY_FIXTURE === "1",
	});
	return Object.freeze({
		authority,
		authorityBackend,
		backend,
		dispatch,
		endpoints: Object.freeze(endpoints),
		ready: Object.freeze({
			protocol: "POSTA_OPERATIONAL_V2_SYSTEMD_COMPOSITION_FIXTURE_READY_V1",
			ready: true,
			authoritySynthetic: true,
			preSystemdMaterialReady: true,
            checkpointV3: migration?.evidence ?? null,
			systemdServicesReady: false,
			dispatchDataPathExercised: false,
			authorityExternalVerified: false,
			dispatchArtifactsIntegrityManifestCovered: false,
			dispatchSourcesIntegrityManifestCovered: true,
			nodeRuntimeSha256,
			transportSha256,
			credentialCount,
			endpoints,
			credentialSets: {
				coordinator: Object.keys(backend.coordinator.files).sort(),
				observer: ["main", "dlq"],
				dispatch: ["anchor", "ledger-key", "transport-config", "client-pki"],
			},
			guardConfigs: ["main", "dlq"],
			backendPid: process.pid,
		}),
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	let materializer;
	let evidenceTimer;
	try {
		materializer = await createOperationalV2SystemdCompositionMaterializer({ identity: fixedIdentity, ...fixedEndpoints });
		evidenceTimer = setInterval(() => writeFileSync(
			"/run/posta-systemd-authority-status.json",
			JSON.stringify(materializer.authorityBackend.status()), { mode: 0o600 },
		), 1000);
		process.stdout.write(`${JSON.stringify(materializer.ready)}\n`);
		const done = new Promise((resolve) => {
			process.once("SIGTERM", resolve);
			process.once("SIGINT", resolve);
		});
		await done;
		await materializer.backend.close();
		await materializer.authorityBackend.close();
	} catch (error) {
		if (materializer?.backend) await materializer.backend.close().catch(() => {});
		if (materializer?.authorityBackend) await materializer.authorityBackend.close().catch(() => {});
		process.stderr.write(`${error instanceof Error ? error.stack : "materializer unavailable"}\n`);
		process.exitCode = 1;
	} finally {
		clearInterval(evidenceTimer);
	}
}
