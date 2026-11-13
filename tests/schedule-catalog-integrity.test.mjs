import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CURRENT_SCHEMA_SQL } from '../server/migrations/0001-current-schema.mjs';
import { APPROVAL_SCHEMA_SQL } from '../server/migrations/0002-campaign-approval.mjs';
import { SNS_IDENTITY_SCHEMA_SQL } from '../server/migrations/0003-sns-event-identity.mjs';
import { MAINTENANCE_ATTRIBUTION_SCHEMA_SQL } from '../server/migrations/0004-maintenance-attribution.mjs';
import migration, { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from '../server/migrations/0005-campaign-schedule-intents.mjs';

test('0005 rejects NUL and invalid UTF-8 in every catalog field, including after reopen',()=>{
  for (const column of ['type','name','tbl_name','sql']) for (const bytes of ['006576696C','80']) {
    const dir=mkdtempSync(join(tmpdir(),'posta-catalog-bytes-'));
    const path=join(dir,'fixture.sqlite');
    let db=new DatabaseSync(path);
    try {
      db.exec(CURRENT_SCHEMA_SQL+APPROVAL_SCHEMA_SQL+SNS_IDENTITY_SCHEMA_SQL+MAINTENANCE_ATTRIBUTION_SCHEMA_SQL+CAMPAIGN_SCHEDULE_SCHEMA_SQL);
      migration.validateSchema(db);
      if (db.enableDefensive) db.enableDefensive(false);
      db.exec(`PRAGMA writable_schema=ON; UPDATE sqlite_schema SET ${column}=CAST(CAST(${column} AS BLOB)||X'${bytes}' AS TEXT) WHERE name='campaign_schedule_intents'; PRAGMA writable_schema=OFF`);
      assert.throws(()=>migration.validateSchema(db),/incompatível/,`${column} ${bytes}`);
      db.close(); db=null;
      try { db=new DatabaseSync(path); } catch { db=null; }
      if (db) assert.throws(()=>migration.validateSchema(db));
    } finally {if(db) db.close();rmSync(dir,{recursive:true,force:true});}
  }
});
