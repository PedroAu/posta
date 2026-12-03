import {CAMPAIGN_RUNTIME_SQL} from '../campaign-runtime-status.mjs';
// Exact statements used by the private schedule-operation decision.
export const scheduleOperationStatements = Object.freeze([
  ...[CAMPAIGN_RUNTIME_SQL.available,CAMPAIGN_RUNTIME_SQL.read,CAMPAIGN_RUNTIME_SQL.published].map(sql=>[sql,'get']),
  [
    "SELECT * FROM campaign_schedule_audit WHERE intent_id=?",
    "all"
  ],
  [
    "SELECT * FROM campaign_schedule_materializations WHERE intent_id=?",
    "get"
  ],
  [
    "SELECT * FROM campaign_schedule_auto_attempts WHERE intent_id=?",
    "get"
  ],
  [
    "SELECT 1 FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'",
    "get"
  ],
  [
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_materializations'",
    "get"
  ],
  [
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_auto_attempts'",
    "get"
  ],
  [
    "SELECT 1 FROM users WHERE id=? AND tenant=?",
    "get"
  ],
  [
    "SELECT * FROM campaign_schedule_intents WHERE tenant=? AND campaign=?",
    "all"
  ],
  [
    "SELECT * FROM campaign_schedule_intents i WHERE tenant=? AND campaign=? AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='cancel')",
    "get"
  ],
  [
    "INSERT INTO campaign_schedule_intents VALUES(?,?,?,?,?,?,?,?,?)",
    "run"
  ],
  [
    "INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)",
    "run"
  ],
  [
    "SELECT 1 FROM campaign_schedule_auto_attempts WHERE tenant=? AND campaign=? LIMIT 1",
    "get"
  ],
  [
    "SELECT * FROM campaign_schedule_intents WHERE id=? AND tenant=? AND campaign=?",
    "get"
  ],
  [
    "SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=?",
    "get"
  ],
  [
    "SELECT 1 FROM users u JOIN entities e ON e.tenant=u.tenant AND e.kind=? WHERE u.id=? AND u.tenant=? AND e.id=?",
    "get"
  ],
  [
    "SELECT * FROM campaign_schedule_operations WHERE operation_id=?",
    "get"
  ],
  [
    "INSERT INTO campaign_schedule_operations VALUES(?,?,?,?,?,?,?,?,?)",
    "run"
  ],
  [
    "UPDATE campaign_schedule_operations SET state=?,result=? WHERE operation_id=?",
    "run"
  ],
  [
    "SELECT settings FROM tenants WHERE id=?",
    "get"
  ],
  [
    "SELECT email FROM suppressions WHERE tenant=?",
    "all"
  ],
  [
    "SELECT * FROM campaign_revisions WHERE tenant=? AND campaign=? AND id=?",
    "get"
  ],
  [
    "SELECT id,actor,approved_at,invalidated_at,invalidation_reason FROM campaign_approvals WHERE tenant=? AND revision=?",
    "get"
  ],
  [
    "SELECT id,data,created FROM entities WHERE tenant=? AND kind='campaigns' AND id=?",
    "get"
  ],
  [
    "SELECT * FROM contacts WHERE tenant=? ORDER BY created DESC",
    "all"
  ],
  [
    "SELECT value FROM meta WHERE key=?",
    "get"
  ]
]);
