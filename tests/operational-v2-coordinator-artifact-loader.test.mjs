import {
	artifactNames,
	createOperationalV2CoordinatorArtifactMaterial,
	rehashPlan,
} from "./helpers/operational-v2-coordinator-artifact-material.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createOperationalV2AuthorityFixture } from "./helpers/operational-v2-authority-fixture.mjs";
import { loadOperationalV2CoordinatorArtifacts } from "../server/intake/operational-v2-coordinator-artifact-loader.mjs";
import {
	assertOperationalV2CoordinatorArtifacts,
	loadOperationalV2CoordinatorArtifactsFixture,
} from "../server/intake/operational-v2-coordinator-artifact-loader-engine.mjs";
import { assertOperationalV2UnifiedWitnessBindings } from "../server/intake/operational-v2-unified-witness-bindings.mjs";

const old = Object.fromEntries(
	["NODE_ENV", "AWS_LAMBDA_FUNCTION_NAME", "POSTA_TEST_SLICE"].map((k) => [
		k,
		process.env[k],
	]),
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
let fixture;
before(async () => {
	process.env.NODE_ENV = "production";
	process.env.AWS_LAMBDA_FUNCTION_NAME = "artifact-fixture";
	fixture = await createOperationalV2AuthorityFixture();
	process.env.NODE_ENV = "test";
	process.env.POSTA_TEST_SLICE = "1";
	delete process.env.AWS_LAMBDA_FUNCTION_NAME;
});
after(() => {
	for (const [name, value] of Object.entries(old))
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
});
function provision(mutate = () => {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "posta-v2-artifacts-")));
	const dir = join(root, "credentials");
	const { artifacts, anchor } =
		createOperationalV2CoordinatorArtifactMaterial(fixture);
	mutate(artifacts, anchor);
	mkdirSync(dir, { mode: 0o700 });
	for (const [key, suffix] of Object.entries(artifactNames)) {
		anchor[`${key}Sha256`] = hash(artifacts[key]);
		writeFileSync(join(dir, `posta-authority-v2-${suffix}`), artifacts[key], {
			mode: 0o400,
		});
	}
	const anchorBytes = Buffer.from(JSON.stringify(anchor));
	writeFileSync(join(dir, "posta-authority-v2-anchor.json"), anchorBytes, {
		mode: 0o400,
	});
	const pinPath = join(root, "anchor.sha256");
	writeFileSync(pinPath, hash(anchorBytes) + "\n", { mode: 0o444 });
	chmodSync(dir, 0o500);
	const pinFd = openSync(pinPath, "r");
	return {
		root,
		dir,
		pinFd,
		pinPath,
		load: () =>
			loadOperationalV2CoordinatorArtifactsFixture({
				directory: dir,
				pinFd,
				uid: process.getuid(),
				gid: process.getgid(),
			}),
		close() {
			closeSync(pinFd);
			chmodSync(dir, 0o700);
			rmSync(root, { recursive: true, force: true });
		},
	};
}

test("fixed loader rejects arguments and non-production role before reading credentials", () => {
	assert.throws(() => loadOperationalV2CoordinatorArtifacts());
	assert.throws(() =>
		loadOperationalV2CoordinatorArtifacts({ directory: "/tmp" }),
	);
});

test("only the completed pinned load authenticates an artifact snapshot", () => {
	const f = provision();
	try {
		const snapshot = f.load();
		assert.equal(assertOperationalV2CoordinatorArtifacts(snapshot), snapshot);
		for (const untrusted of [
			{},
			{ ...snapshot },
			JSON.parse(JSON.stringify(snapshot)),
			new Proxy(snapshot, {}),
		]) {
			assert.throws(() => assertOperationalV2CoordinatorArtifacts(untrusted));
		}
	} finally {
		f.close();
	}
});

test("artifact provenance is revoked when a loaded credential becomes writable", () => {
	const f = provision();
	try {
		const snapshot = f.load();
		const anchor = join(f.dir, "posta-authority-v2-anchor.json");
		chmodSync(anchor, 0o600);
		assert.throws(() => assertOperationalV2CoordinatorArtifacts(snapshot));
		chmodSync(anchor, 0o400);
		assert.throws(() => assertOperationalV2CoordinatorArtifacts(snapshot));
	} finally {
		f.close();
	}
});

test("independent anchor and signed artifacts produce immutable data without authority", () => {
	const f = provision();
	try {
		const value = f.load();
		assert.equal(
			value.main.plan.pending.generationId,
			fixture.verifiedHandover.payload.newGenerationId,
		);
		assert.equal(
			value.dlq.plan.previous.subjectId,
			fixture.verifiedHandover.payload.oldSessionId,
		);
		assert.equal(value.authorityCurrent, false);
		assert.equal(value.send, false);
		assert.equal(Object.isFrozen(value.anchor.table), true);
		assert.equal(Object.isFrozen(value.main.bound.publicKey), true);
		assert.notEqual(
			hash(value.main.witnessPublicKey.export({ type: "spki", format: "der" })),
			value.main.pins.observerKeyId,
		);
		assert.throws(() => assertOperationalV2UnifiedWitnessBindings(value));
		assert.throws(() => {
			value.anchor.table.tableName = "other";
		});
		assert.equal(f.load().main.pinsDigest, value.main.pinsDigest);
	} finally {
		f.close();
	}
});

test("signed-file hashes do not bypass signature, identity, key separation or continuity", () => {
	for (const mutate of [
		(_a, anchor) => {
			anchor.generationId = "other-generation";
		},
		(_a, anchor) => {
			anchor.table = {
				...anchor.table,
				tableId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
			};
		},
		(a) => {
			a.handover = Buffer.from(
				JSON.stringify({
					...JSON.parse(a.handover),
					envelope: {
						...JSON.parse(a.handover).envelope,
						signature: "A".repeat(86),
					},
				}),
			);
		},
		(a) => {
			a.mainWitnessPublicKey = Buffer.from(a.administrativePublicKey);
		},
		(a) => {
			a.mainWitnessPins = Buffer.from(a.dlqWitnessPins);
		},
		(a) => {
			const p = JSON.parse(a.mainPlan);
			p.previous.generationId = "different-old-generation";
			a.mainPlan = rehashPlan(p);
		},
		(a) => {
			const p = JSON.parse(a.dlqPlan);
			p.previous.subjectId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
			a.dlqPlan = rehashPlan(p);
		},
		(a) => {
			const b = JSON.parse(a.mainBundle);
			b.bindingSignature = "A".repeat(86);
			a.mainBundle = Buffer.from(JSON.stringify(b));
		},
	]) {
		const f = provision(mutate);
		try {
			assert.throws(() => f.load());
		} finally {
			f.close();
		}
	}
});

test("external pin mismatch, writable credential, symlink and hardlink are refused", () => {
	for (const change of [
		(f) => {
			const bytes = readFileSync(f.pinPath);
			bytes[0] |= 0x80;
			chmodSync(f.pinPath, 0o644);
			writeFileSync(f.pinPath, bytes);
			chmodSync(f.pinPath, 0o444);
		},
		(f) => {
			chmodSync(f.pinPath, 0o644);
			writeFileSync(f.pinPath, "0".repeat(64) + "\n");
			chmodSync(f.pinPath, 0o444);
		},
		(f) => chmodSync(join(f.dir, "posta-authority-v2-main-plan.json"), 0o600),
		(f) => {
			chmodSync(f.dir, 0o700);
			const path = join(f.dir, "posta-authority-v2-main-plan.json");
			const other = join(f.root, "outside.json");
			writeFileSync(other, readFileSync(path), { mode: 0o400 });
			unlinkSync(path);
			symlinkSync(other, path);
			chmodSync(f.dir, 0o500);
		},
		(f) => {
			chmodSync(f.dir, 0o700);
			linkSync(
				join(f.dir, "posta-authority-v2-main-plan.json"),
				join(f.root, "linked.json"),
			);
			chmodSync(f.dir, 0o500);
		},
	]) {
		const f = provision();
		try {
			change(f);
			assert.throws(() => f.load());
		} finally {
			f.close();
		}
	}
});
