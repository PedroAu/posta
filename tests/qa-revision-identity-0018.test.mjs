import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { auditCampaignRevisionIdentities } from "../server/campaign-revision-identity-audit.mjs";
import migration from "../server/migrations/0018-campaign-revision-identity.mjs";
import { loadMigrations } from "../server/migrations/runner.mjs";
import { populateOperationalScheduleFixture } from "./helpers/operational-schedule-seed.mjs";

async function source(path = ":memory:") {
	const db = new DatabaseSync(path);
	db.exec(
		"PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN",
	);
	for (const item of (await loadMigrations()).filter((row) => row.id <= "0017"))
		item.up(db);
	db.exec("COMMIT");
	return db;
}
const catalogue = (db) =>
	db
		.prepare(
			"SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name",
		)
		.all();
const rows = (db, table) =>
	db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
function history(db, id) {
	db.prepare(
		"INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)",
	).run(
		id,
		"tenant\0old",
		"campaign\0old",
		"actor",
		"old",
		"v",
		"a",
		'{"audience":{"eligible":[]}}',
		"old",
		"old",
	);
}
function finish(db) {
	if (db.isTransaction) db.exec("ROLLBACK");
	db.close();
}

test("0018 preserves invalidated historical approval bindings and counters without reauthorizing them", async () => {
	const db = await source();
	try {
		const seed = populateOperationalScheduleFixture(db, { contacts: 2 });
		const job = (id, contact, email) =>
			db
				.prepare(
					"INSERT INTO jobs(id,tenant,campaign,contact,email,status,mode,html,subject,sender,reply_to,token,created) VALUES(?,'tenant','campaign',?,?,'queued','ses','','','','',?,'old')",
				)
				.run(id, contact, email, `token-${id}`);
		job("historical-job", "c", "person@example.invalid");
		db.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)").run(
			"historical-job",
			"tenant",
			"campaign",
			seed.request.revision,
		);
		// A normal contact edit invalidates approval/revision while retaining history.
		db.prepare(
			"UPDATE contacts SET name='Pessoa atualizada' WHERE id='c'",
		).run();
		assert.notEqual(
			db.prepare("SELECT invalidated_at FROM campaign_revisions").get()
				.invalidated_at,
			null,
		);
		const tables = [
			"campaign_revisions",
			"campaign_approvals",
			"campaign_job_approvals",
			"campaign_queue_quota",
			"campaign_queue_campaign_counts",
			"campaign_queue_intent_counts",
			"jobs",
		];
		const before = Object.fromEntries(
			tables.map((table) => [table, rows(db, table)]),
		);
		const schema = catalogue(db);
		db.exec("BEGIN");
		migration.up(db);
		for (const table of tables)
			assert.deepEqual(rows(db, table), before[table]);
		assert.equal(auditCampaignRevisionIdentities(db).rows, 1);
		assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
		job("new-job", "c1", "person1@example.invalid");
		assert.throws(
			() =>
				db
					.prepare("INSERT INTO campaign_job_approvals VALUES(?,?,?,?)")
					.run("new-job", "tenant", "campaign", seed.request.revision),
			/Job fora do público aprovado/,
		);
		assert.equal(
			db.prepare("SELECT count(*) n FROM campaign_job_approvals").get().n,
			1,
		);
		db.exec("ROLLBACK");
		assert.deepEqual(catalogue(db), schema);
		for (const table of tables)
			assert.deepEqual(rows(db, table), before[table]);
	} finally {
		finish(db);
	}
});

test("0018 migration savepoint rolls back a normal temporary-name conflict and preserves the caller transaction", async () => {
	const db = await source();
	try {
		const before = catalogue(db);
		db.exec(
			"CREATE TEMP TABLE posta_revision_identity_bindings(value TEXT); INSERT INTO temp.posta_revision_identity_bindings VALUES('caller-owned'); BEGIN",
		);
		history(db, "outer-write");
		assert.throws(() => migration.up(db), /already exists/);
		assert.equal(db.isTransaction, true);
		assert.deepEqual(catalogue(db), before);
		assert.equal(
			db.prepare("SELECT id FROM campaign_revisions").get().id,
			"outer-write",
		);
		assert.equal(
			db
				.prepare("SELECT value FROM temp.posta_revision_identity_bindings")
				.get().value,
			"caller-owned",
		);
		db.exec("DROP TABLE temp.posta_revision_identity_bindings");
		migration.up(db);
		assert.equal(auditCampaignRevisionIdentities(db).rows, 1);
		db.exec("COMMIT");
	} finally {
		finish(db);
	}
});

test("0018 uncommitted process exit preserves 0017; committed reopen keeps NULL multiplicity and old payloads", async () => {
	const directory = mkdtempSync(join(tmpdir(), "posta-qa-identity-"));
	const path = join(directory, "main.sqlite");
	let db;
	try {
		db = await source(path);
		history(db, null);
		history(db, null);
		history(db, Buffer.from([255, 0, 65]));
		const before = rows(db, "campaign_revisions");
		const schema = catalogue(db);
		db.close();
		db = null;
		const child = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
      import {DatabaseSync} from 'node:sqlite';
      import migration from './server/migrations/0018-campaign-revision-identity.mjs';
      const db=new DatabaseSync(process.argv[1]);
      db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF; BEGIN');
      migration.up(db);
      process.exit(0); // Deliberately no COMMIT and no db.close().
    `,
				path,
			],
			{ cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 30000 },
		);
		assert.equal(child.status, 0, child.stderr);
		db = new DatabaseSync(path);
		db.exec(
			"PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA trusted_schema=OFF",
		);
		assert.deepEqual(catalogue(db), schema);
		assert.deepEqual(rows(db, "campaign_revisions"), before);
		db.exec("BEGIN");
		migration.up(db);
		db.exec("COMMIT");
		db.close();
		db = new DatabaseSync(path);
		db.exec("BEGIN");
		migration.validateSchema(db);
		assert.deepEqual(rows(db, "campaign_revisions"), before);
		assert.equal(auditCampaignRevisionIdentities(db).rows, 3);
		assert.equal(
			db
				.prepare(
					"SELECT count(*) n FROM campaign_revision_identity WHERE id IS NULL",
				)
				.get().n,
			2,
		);
		assert.equal(
			db.prepare("SELECT count(*) n FROM intake_revision_purpose").get().n,
			0,
		);
		assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
	} finally {
		if (db) finish(db);
		rmSync(directory, { recursive: true, force: true });
	}
});
