// Disposable command used only by the opt-in Linux/systemd staging-chain
// fixture. Production units provide the real namespaces and sandbox; this
// command records a synthetic, closed-gate proof without opening a database,
// provider connection or network socket.
import {
	chmodSync,
	closeSync,
	constants,
	fsyncSync,
	openSync,
	readFileSync,
	readlinkSync,
	writeSync,
} from "node:fs";

const root = "/run/posta-recovery-staging-v2-chain-fixture";
const marker = "/run/posta-recovery-staging-v2-chain-fixture-only";
const stages = Object.freeze({ materializer: 1, publisher: 2, validator: 3 });
const closedGates = Object.freeze({
	physicalTableBound: false,
	authorityCurrent: false,
	authorityHeadVerified: false,
	recoveryValidated: false,
	recoveryPermitted: false,
	activationPermitted: false,
	production: false,
	clean: false,
	admission: false,
	ack: false,
	deletePermitted: false,
	retryPermitted: false,
	send: false,
	productionReady: false,
});
const forbiddenEnvironment = Object.freeze([
	"AWS_ACCESS_KEY_ID",
	"AWS_SECRET_ACCESS_KEY",
	"AWS_SESSION_TOKEN",
	"AWS_PROFILE",
	"AWS_DEFAULT_PROFILE",
	"AWS_WEB_IDENTITY_TOKEN_FILE",
	"AWS_ROLE_ARN",
	"SES_ENDPOINT",
	"SQS_ENDPOINT",
	"SEND_ENABLED",
	"TEST_SEND_ENABLED",
]);
const fail = () => new Error("recovery staging v2 systemd fixture unavailable");
const canonical = (value) => Buffer.from(`${JSON.stringify(value)}\n`);

function loadStage(stage) {
	let value;
	try {
		const bytes = readFileSync(`${root}/${stage}.json`);
		value = JSON.parse(bytes);
		if (!canonical(value).equals(bytes)) throw fail();
	} catch {
		throw fail();
	}
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.version !== 1 ||
		value.fixture !== "POSTA_RECOVERY_STAGING_V2_SYSTEMD_CHAIN" ||
		value.stage !== stage ||
		value.order !== stages[stage] ||
		value.privateNetwork !== true ||
		value.providerEnvironmentAbsent !== true ||
		JSON.stringify(value.gates) !== JSON.stringify(closedGates)
	)
		throw fail();
}

function writeExclusive(path, bytes) {
	let fd;
	try {
		fd = openSync(
			path,
			constants.O_WRONLY |
				constants.O_CREAT |
				constants.O_EXCL |
				constants.O_NOFOLLOW |
				constants.O_CLOEXEC,
			0o440,
		);
		let offset = 0;
		while (offset < bytes.length)
			offset += writeSync(fd, bytes, offset, bytes.length - offset);
		fsyncSync(fd);
		chmodSync(path, 0o440);
	} catch {
		throw fail();
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

if (
	process.platform !== "linux" ||
	process.env.NODE_ENV !== "test" ||
	process.env.POSTA_TEST_SLICE !== "1" ||
	process.env.POSTA_RECOVERY_STAGING_V2_CHAIN_FIXTURE !== "1" ||
	process.argv.length !== 2 ||
	readFileSync(marker, "utf8") !==
		"disposable-recovery-staging-v2-chain-only\n" ||
	readFileSync("/proc/1/comm", "utf8").trim() !== "systemd"
)
	throw fail();

const stage = process.env.POSTA_RECOVERY_STAGING_V2_CHAIN_STAGE;
if (!Object.hasOwn(stages, stage)) throw fail();
for (const name of forbiddenEnvironment)
	if (Object.hasOwn(process.env, name)) throw fail();

// PrivateNetwork=yes must put the command in a different network namespace
// from PID 1. No connection attempt is made: the fixture remains offline.
if (readlinkSync("/proc/self/ns/net") === readlinkSync("/proc/1/ns/net"))
	throw fail();

if (stage === "publisher") loadStage("materializer");
if (stage === "validator") {
	loadStage("materializer");
	loadStage("publisher");
}

writeExclusive(
	`${root}/${stage}.json`,
	canonical({
		version: 1,
		fixture: "POSTA_RECOVERY_STAGING_V2_SYSTEMD_CHAIN",
		stage,
		order: stages[stage],
		privateNetwork: true,
		providerEnvironmentAbsent: true,
		gates: closedGates,
	}),
);
