import { createHash } from "node:crypto";
import {
	chmodSync,
	chownSync,
	closeSync,
	constants,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	writeSync,
} from "node:fs";
import {
	artifactNames,
	createOperationalV2CoordinatorArtifactMaterial,
} from "./operational-v2-coordinator-artifact-material.mjs";
import { createOperationalV2AuthorityFixture } from "./operational-v2-authority-fixture.mjs";

const uid = 1000;
const gid = 1000;
const credentialDirectory = "/run/credentials/posta-intake-coordinator.service";
const pinDirectory = "/tmp/posta-coordinator-v2-anchor-pin";
const pinPath = `${pinDirectory}/anchor.sha256`;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const unavailable = () => new Error("coordinator v2 artifact preparation unavailable");

function writeExclusive(path, bytes, owner, group, mode) {
	const descriptor = openSync(
		path,
		constants.O_WRONLY |
			constants.O_CREAT |
			constants.O_EXCL |
			constants.O_NOFOLLOW |
			constants.O_CLOEXEC,
		mode,
	);
	try {
		let offset = 0;
		while (offset < bytes.length)
			offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
		chownSync(path, owner, group);
		chmodSync(path, mode);
		fsyncSync(descriptor);
	} finally {
		closeSync(descriptor);
	}
}

async function main() {
	if (
		process.platform !== "linux" ||
		process.getuid?.() !== 0 ||
		process.geteuid?.() !== 0 ||
		process.env.NODE_ENV !== "production" ||
		process.env.AWS_LAMBDA_FUNCTION_NAME !==
			"posta-coordinator-v2-artifact-preparation-fixture" ||
		process.env.POSTA_TEST_SLICE !== undefined
	)
		throw unavailable();
	mkdirSync("/run/credentials", { mode: 0o755 });
	const parent = lstatSync("/run/credentials");
	if (
		!parent.isDirectory() ||
		parent.uid !== 0 ||
		parent.gid !== 0 ||
		(parent.mode & 0o7777) !== 0o755
	)
		throw unavailable();
	mkdirSync(credentialDirectory, { mode: 0o700 });
	chownSync(credentialDirectory, uid, gid);
	mkdirSync(pinDirectory, { mode: 0o700 });
	chownSync(pinDirectory, 0, 0);

	const fixture = await createOperationalV2AuthorityFixture();
	const { artifacts, anchor } =
		createOperationalV2CoordinatorArtifactMaterial(fixture);
	for (const [key, suffix] of Object.entries(artifactNames)) {
		const bytes = Buffer.from(artifacts[key]);
		anchor[`${key}Sha256`] = hash(bytes);
		writeExclusive(
			`${credentialDirectory}/posta-authority-v2-${suffix}`,
			bytes,
			uid,
			gid,
			0o400,
		);
	}
	const anchorBytes = Buffer.from(JSON.stringify(anchor));
	writeExclusive(
		`${credentialDirectory}/posta-authority-v2-anchor.json`,
		anchorBytes,
		uid,
		gid,
		0o400,
	);
	writeExclusive(
		pinPath,
		Buffer.from(`${hash(anchorBytes)}\n`, "ascii"),
		0,
		0,
		0o444,
	);
	chmodSync(credentialDirectory, 0o500);
	process.stdout.write(
		'{"protocol":"POSTA_COORDINATOR_V2_ARTIFACT_PREPARATION_FIXTURE_V1","setupComplete":true}\n',
	);
}

try {
	await main();
} catch {
	process.exitCode = 1;
}
