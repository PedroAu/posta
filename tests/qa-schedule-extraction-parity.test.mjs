import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createStore } from "../server/db.mjs";
import { campaignSchema } from "../server/domain.mjs";
import { parseStoredCampaign } from "../server/campaign-content-contract.mjs";
import { createCampaignApprovalOperations } from "../server/campaign-approvals-engine.mjs";
import * as legacyApproval from "../server/campaign-approvals.mjs";
import * as legacySchedule from "../server/campaign-schedule-intents.mjs";
import { createScheduleIntentOperations } from "../server/campaign-schedule-intents-engine.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/campaign-schedule-schema.mjs";
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "../server/migrations/0006-schedule-operation-reconciliation.mjs";

const approvals = createCampaignApprovalOperations(parseStoredCampaign);
const schedules = createScheduleIntentOperations(approvals.inspectCampaignApproval);
const now = Date.parse("2026-12-02T12:00:00Z");
function fixture(t) {
  const store = createStore(":memory:");
  t.after(() => store.db.close());
  store.db.exec(APPROVAL_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL + SCHEDULE_OPERATIONS_SCHEMA_SQL);
  store.db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("tenant", "Company", 0, JSON.stringify({company:"Company",address:"Street 123"}));
  store.db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("actor", "tenant", "owner@example.invalid", "Owner", "test");
  store.addContact("tenant", {name:"Person",email:"person@example.invalid",tag:"tag",status:"subscribed",consent:true,source:"test"});
  const campaign = store.save("tenant", "campaigns", {name:"Campaign",status:"draft",subject:"Subject",senderName:"Owner",senderEmail:"owner@example.invalid",replyTo:"reply@example.invalid",segment:"tag",blocks:[{id:"b",type:"text",content:"Hello",color:"#45354d",url:""}]});
  const args = {tenant:"tenant",actor:"actor",campaign:campaign.id,purpose:"Purpose",windowStart:"2026-12-02T13:00:00Z",windowEnd:"2026-12-02T14:00:00Z",now};
  const review = legacyApproval.createCampaignRevision(store,args);
  legacyApproval.approveCampaignRevision(store,{...args,revision:review.id});
  const input = {...args,operationId:randomUUID(),payload:{action:"create",revision:review.id,dueAt:"2026-12-02T10:00:00-03:00",mode:"ses"}};
  return {store,campaign,args,review,input};
}

test("QA static campaign parser matches legacy boundary values and normalization", () => {
  const base={name:"Valid"};
  const variants=[base,{...base,name:" x "},{...base,name:"😀".repeat(80)},{...base,name:"😀".repeat(81)},
    ...["a+b@example.com","'a@example.com","a..b@example.com","a@-example.com","a@example-.com","a@例子.com","a@example.c","a@example.com\n"].map(senderEmail=>({...base,senderEmail})),
    ...[null,0,false,"",undefined].map(subject=>({...base,subject})),
    ...["#AABBcc","#abc","#1234567",null].map(color=>({...base,blocks:[{id:"",type:"divider",color}]})),
    {...base,audienceMode:"fixed",audienceName:" Name ",audienceEmails:[" X@Example.COM ","x@example.com"],unknown:"stripped"},
    {...base,audienceEmails:Array(15001).fill("a@example.com")},
    {...base,blocks:Array(81).fill({id:"b",type:"text"})}];
  for (const [field, maximum] of [["name",160],["subject",200],["preheader",200],["senderName",100],["audienceName",120],["segment",100]]) {
    variants.push({...base,[field]:"😀".repeat(maximum)}, {...base,[field]:"😀".repeat(maximum+1)});
  }
  for (const [field, maximum] of [["id",100],["content",10000],["url",2000]]) {
    for (const length of [maximum, maximum+1]) variants.push({...base,blocks:[{id:"b",type:"text",[field]:"😀".repeat(length)}]});
  }
  for(const value of variants) {
    const expected=campaignSchema.safeParse(value);
    if(expected.success) assert.deepEqual(parseStoredCampaign(value),expected.data);
    else assert.throws(()=>parseStoredCampaign(value));
  }
});

test("QA static approval inspection preserves approved identity and detects content drift", (t) => {
  const f=fixture(t), inspect={...f.args,revision:f.review.id};
  assert.deepEqual(approvals.inspectCampaignApproval(f.store,inspect),legacyApproval.inspectCampaignApproval(f.store,inspect));
  f.store.save("tenant","campaigns",{...f.campaign,subject:"Changed"},f.campaign.id);
  assert.deepEqual(approvals.inspectCampaignApproval(f.store,inspect),legacyApproval.inspectCampaignApproval(f.store,inspect));
  const result=schedules.executeScheduleOperation(f.store,f.input);
  assert.equal(result.state,"rejected");
  assert.equal(result.result.status,409);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM campaign_schedule_intents").get().n,0);
});

test("QA schedule UUID retains exact offset and rejection while cancellation stays audited once", (t) => {
  const f=fixture(t);
  const first=legacySchedule.executeScheduleOperation(f.store,f.input);
  assert.equal(first.state,"completed");
  assert.equal(first.result.offset,"-03:00");
  assert.deepEqual(schedules.executeScheduleOperation(f.store,f.input),first);
  const sameInstant={...f.input,payload:{...f.input.payload,dueAt:"2026-12-02T13:00:00Z"}};
  assert.throws(()=>schedules.executeScheduleOperation(f.store,sameInstant),{status:409});
  const conflicting={...sameInstant,operationId:randomUUID()};
  const rejected=schedules.executeScheduleOperation(f.store,conflicting);
  assert.equal(rejected.state,"rejected");
  assert.deepEqual(legacySchedule.executeScheduleOperation(f.store,conflicting),rejected);
  const cancel={...f.input,operationId:randomUUID(),payload:{action:"cancel",intentId:first.result.id}};
  const cancelled=schedules.executeScheduleOperation(f.store,cancel);
  assert.equal(cancelled.result.status,"cancelled");
  assert.deepEqual(legacySchedule.executeScheduleOperation(f.store,cancel),cancelled);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM campaign_schedule_audit WHERE action='cancel'").get().n,1);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM jobs").get().n,0);
});

test("QA close tombstone survives delayed submission and hides foreign actor UUID", (t) => {
  const f=fixture(t);
  const closed=schedules.closeScheduleOperation(f.store,f.input);
  assert.equal(closed.state,"closed");
  assert.deepEqual(legacySchedule.executeScheduleOperation(f.store,{...f.input,now:now+86400000}),closed);
  f.store.db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("other", "tenant", "other@example.invalid", "Other", "test");
  assert.throws(()=>schedules.inspectScheduleOperation(f.store,{...f.input,actor:"other"}),{status:404});
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM campaign_schedule_intents").get().n,0);
});
