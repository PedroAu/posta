import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { CURRENT_SCHEMA_SQL } from "../server/migrations/0001-current-schema.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";

function fixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL);
  for (const tenant of ["a", "b", "c", "unaffected"]) {
    db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(tenant, tenant, 0, "{}");
    db.prepare("INSERT INTO entities VALUES(?,?,?,?,?)").run(`campaign-${tenant}`, tenant, "campaigns", '{"subject":"original"}', "2026-11-03");
    db.prepare("INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`r-${tenant}`, tenant, `campaign-${tenant}`, "owner", "2026-11-03", "v", "a", JSON.stringify({ audience: { eligible: [] } }), "2026-11-03T00:00:00Z", "2099-01-01T00:00:00Z");
    db.prepare("INSERT INTO campaign_approvals(id,tenant,campaign,revision,actor,approved_at) VALUES(?,?,?,?,?,?)").run(`approval-${tenant}`, tenant, `campaign-${tenant}`, `r-${tenant}`, "owner", "2026-11-03");
  }
  db.prepare("INSERT INTO entities VALUES(?,?,?,?,?)").run("template-a", "a", "templates", "{}", "2026-11-03");
  return db;
}

function assertInvalidated(db, expected, label) {
  for (const tenant of ["a", "b", "c", "unaffected"]) {
    for (const table of ["campaign_revisions", "campaign_approvals"]) {
      const row = db.prepare(`SELECT invalidated_at FROM ${table} WHERE id=?`).get(table === "campaign_revisions" ? `r-${tenant}` : `approval-${tenant}`);
      assert.equal(Boolean(row.invalidated_at), expected.includes(tenant), `${label}/${tenant}/${table}`);
    }
  }
}

test("colisões e mudanças de entidades invalidam campanhas atingidas sem afetar outras", () => {
  const cases = [
    ["template-update-replace", ["b"], (db) => db.prepare("UPDATE OR REPLACE entities SET id=? WHERE id=?").run("campaign-b", "template-a")],
    ["campaign-update-replace", ["b", "c"], (db) => db.prepare("UPDATE OR REPLACE entities SET id=? WHERE id=?").run("campaign-b", "campaign-c")],
    ["template-insert-replace", ["b"], (db) => db.prepare("INSERT OR REPLACE INTO entities VALUES(?,?,?,?,?)").run("campaign-b", "a", "templates", "{}", "2026-11-03")],
    ["change-kind", ["b"], (db) => db.prepare("UPDATE entities SET kind='templates' WHERE id='campaign-b'").run()],
    ["change-tenant", ["b"], (db) => db.prepare("UPDATE entities SET tenant='c' WHERE id='campaign-b'").run()],
    ["change-id", ["b"], (db) => db.prepare("UPDATE entities SET id='renamed-b' WHERE id='campaign-b'").run()],
    ["operational-only", [], (db) => db.prepare("UPDATE entities SET data=? WHERE id='campaign-b'").run('{"subject":"original","status":"paused"}')],
    ["unrelated-template", [], (db) => db.prepare("UPDATE entities SET data=? WHERE id='template-a'").run('{"name":"changed"}')],
  ];
  for (const foreignKeys of ["OFF", "ON"]) {
    for (const recursive of ["OFF", "ON"]) {
      for (const [name, expected, action] of cases) {
        const db = fixture();
        try {
          db.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=${recursive};`);
          action(db);
          assertInvalidated(db, expected, `${foreignKeys}/${recursive}/${name}`);
          if (name === "template-update-replace") {
            db.prepare("UPDATE entities SET id='template-a' WHERE id='campaign-b'").run();
            db.prepare("INSERT INTO entities VALUES(?,?,?,?,?)").run("campaign-b", "b", "campaigns", '{"subject":"original"}', "2026-11-03");
            assertInvalidated(db, expected, `${foreignKeys}/${recursive}/${name}/restored`);
          }
        } finally { db.close(); }
      }
    }
  }
});

test("alteração e colisão de IDs de tenant invalidam identidades atingidas", () => {
  for (const foreignKeys of ["OFF", "ON"]) {
    for (const recursive of ["OFF", "ON"]) {
      for (const collision of [false, true]) {
        // Keep the tenant fixture free of child rows so legitimate foreign-key
        // restrictions do not mask the identity collision being exercised.
        const isolated = new DatabaseSync(":memory:");
        try {
          isolated.exec(CURRENT_SCHEMA_SQL + APPROVAL_SCHEMA_SQL);
          for (const tenant of ["a", "b", "c", "unaffected"]) {
            isolated.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run(tenant, tenant, 0, "{}");
            isolated.prepare("INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end) VALUES(?,?,?,?,?,?,?,?,?,?)").run(`r-${tenant}`, tenant, `campaign-${tenant}`, "owner", "2026-11-03", "v", "a", JSON.stringify({ audience: { eligible: [] } }), "2026-11-03T00:00:00Z", "2099-01-01T00:00:00Z");
            isolated.prepare("INSERT INTO campaign_approvals(id,tenant,campaign,revision,actor,approved_at) VALUES(?,?,?,?,?,?)").run(`approval-${tenant}`, tenant, `campaign-${tenant}`, `r-${tenant}`, "owner", "2026-11-03");
          }
          isolated.exec(`PRAGMA foreign_keys=${foreignKeys}; PRAGMA recursive_triggers=${recursive};`);
          isolated.prepare("UPDATE OR REPLACE tenants SET id=? WHERE id='a'").run(collision ? "b" : "new-tenant");
          assertInvalidated(isolated, collision ? ["a", "b"] : ["a"], `${foreignKeys}/${recursive}/${collision}`);
          assert.equal(isolated.prepare("UPDATE tenants SET name='Novo' WHERE id='c'").run().changes, 1);
          assert.equal(isolated.prepare("SELECT invalidated_at FROM campaign_approvals WHERE id='approval-c'").get().invalidated_at, null);
        } finally { isolated.close(); }
      }
    }
  }
});
