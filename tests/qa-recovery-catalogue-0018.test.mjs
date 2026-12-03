import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
	grantExplicitConsent,
	insertBoundCampaignJob,
} from "../server/consent-ledger.mjs";
import { createStore } from "../server/db.mjs";
import {
	buildMemoryTokenIndex,
	captureTokenReference,
} from "../server/intake/token-reference-snapshot.mjs";
import { applyUp, loadMigrations } from "../server/migrations/runner.mjs";
import { inspectOfflineBootstrapSnapshot } from "../server/operational-preflight.mjs";
import { supportedApplicationSchema } from "../server/supported-application-schema.mjs";

async function fixture(t) {
	const directory = realpathSync(
			mkdtempSync(join(tmpdir(), "posta-qa-offline-0018-")),
		),
		path = join(directory, "main.sqlite");
	const db = createStore(path).db;
	let closed = false;
	const close = () => {
		if (!closed) {
			if (db.isTransaction) db.exec("ROLLBACK");
			db.close();
			closed = true;
		}
	};
	t.after(() => {
		close();
		rmSync(directory, { recursive: true, force: true });
	});
	applyUp({
		db,
		databasePath: path,
		migrations: await loadMigrations(),
		backupDirectory: join(directory, "backups"),
		env: { SEND_ENABLED: "false", TEST_SEND_ENABLED: "false" },
	});
	const stamp = "2026-12-03T12:00:00.000Z",
		token = "b".repeat(64);
	db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(
		"t",
		"Fixture",
		0,
		"{}",
	);
	db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run(
		"owner",
		"t",
		"owner@example.invalid",
		"Owner",
		"!",
	);
	db.prepare("INSERT INTO contacts VALUES(?,?,?,?,?,?,?,?,?)").run(
		"c",
		"t",
		"person@example.invalid",
		"Pessoa",
		"tag",
		"subscribed",
		1,
		"fixture",
		stamp,
	);
	grantExplicitConsent(db, {
		tenant: "t",
		contact: "c",
		purpose: "marketing",
		actor: "owner",
		evidence: "synthetic",
		now: new Date(stamp),
	});
	db.exec("BEGIN");
	insertBoundCampaignJob(db, {
		job: {
			id: "j",
			tenant: "t",
			campaign: "campaign",
			contact: "c",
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
		tenant: "t",
		contact: "c",
		purpose: "marketing",
		now: new Date(stamp),
	});
	db.exec("COMMIT");
	return {
		db,
		path,
		close,
		options: {
			db,
			installationId: "installation",
			tenantId: "t",
			token,
			deliveryKey: Buffer.alloc(32, 7),
		},
	};
}

test("0018 exact readers reject altered identity DDL rather than falling through older catalogues", async (t) => {
	const { db, options } = await fixture(t);
	const indexOptions = {
		db,
		installationId: "installation",
		tenantId: "t",
		deliveryKey: options.deliveryKey,
		lookupKey: Buffer.alloc(32, 8),
		maxRecords: 10,
		assertFence: () => true,
	};
	db.exec("BEGIN");
	const original = captureTokenReference(options);
	db.exec("ROLLBACK");
	for (const change of [
		"ALTER TABLE campaign_revision_identity ADD COLUMN future_version TEXT",
		"DROP TRIGGER revision_identity_no_update",
		"CREATE INDEX future_identity_query ON campaign_revision_identity(tenant,campaign)",
	]) {
		db.exec("BEGIN");
		try {
			db.exec(change);
			assert.throws(
				() => captureTokenReference(options),
				/token reference unavailable/,
			);
			assert.throws(
				() => buildMemoryTokenIndex(indexOptions),
				/token index unavailable/,
			);
		} finally {
			db.exec("ROLLBACK");
		}
		db.exec("BEGIN");
		const changes = db.prepare("SELECT total_changes() n").get().n;
		const current = captureTokenReference(options);
		assert.deepEqual(current, original);
		const index = buildMemoryTokenIndex(indexOptions);
		try {
			assert.equal(
				index.resolve(options.token).deliveryId,
				original.deliveryId,
			);
			assert.equal(index.status().httpAcknowledgementPermitted, false);
		} finally {
			index.close();
		}
		assert.equal(db.prepare("SELECT total_changes() n").get().n, changes);
		db.exec("ROLLBACK");
	}
	const previous = process.env.NODE_ENV;
	try {
		process.env.NODE_ENV = "production";
		db.exec("BEGIN");
		assert.throws(() => captureTokenReference(options), /unavailable/);
		assert.throws(() => buildMemoryTokenIndex(indexOptions), /unavailable/);
	} finally {
		db.exec("ROLLBACK");
		if (previous === undefined) delete process.env.NODE_ENV;
		else process.env.NODE_ENV = previous;
	}
});

test("offline inspection remains read-only and closed; unknown future version and DDL are refused", async (t) => {
	const { path, close } = await fixture(t);
	close();
	const before = readFileSync(path);
	assert.deepEqual(await inspectOfflineBootstrapSnapshot(path), {
		catalogVersion: "0018",
		catalogVerified: true,
		operationalReady: false,
	});
	assert.deepEqual(readFileSync(path), before);
	assert.equal(
		supportedApplicationSchema({
			databaseValid: true,
			schemaVersion: "0019",
			migrations: { pending: [] },
		}),
		false,
	);
	assert.equal(
		supportedApplicationSchema({
			databaseValid: true,
			schemaVersion: "0018",
			migrations: { pending: ["0019"] },
		}),
		false,
	);
	const db = new DatabaseSync(path);
	try {
		db.exec(
			"CREATE INDEX future_identity_query ON campaign_revision_identity(tenant,campaign)",
		);
	} finally {
		db.close();
	}
	const changed = readFileSync(path);
	await assert.rejects(
		inspectOfflineBootstrapSnapshot(path),
		/Snapshot|snapshot/,
	);
	assert.deepEqual(readFileSync(path), changed);
});
