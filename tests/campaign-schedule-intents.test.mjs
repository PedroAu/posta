import test from "node:test";
import assert from "node:assert/strict";
import { createStore } from "../server/db.mjs";
import { SCHEDULE_OPERATIONS_SCHEMA_SQL } from "../server/migrations/0006-schedule-operation-reconciliation.mjs";
import { APPROVAL_SCHEMA_SQL } from "../server/migrations/0002-campaign-approval.mjs";
import { CAMPAIGN_SCHEDULE_SCHEMA_SQL } from "../server/campaign-schedule-schema.mjs";
import { createCampaignRevision, approveCampaignRevision } from "../server/campaign-approvals.mjs";
import { createRealScheduleIntent, cancelRealScheduleIntent, listRealScheduleIntents, executeScheduleOperation, inspectScheduleOperation, closeScheduleOperation, requireConsistentScheduleAudit } from "../server/campaign-schedule-intents.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function fixture(path = ":memory:") {
  const store = createStore(path);
  const db = store.db;
  db.exec(APPROVAL_SCHEMA_SQL + CAMPAIGN_SCHEDULE_SCHEMA_SQL);
  db.prepare("INSERT INTO tenants VALUES(?,?,?,?)").run("t1", "Empresa", 0, JSON.stringify({ company: "Empresa", address: "Rua Exemplo, 123" }));
  db.prepare("INSERT INTO users VALUES(?,?,?,?,?)").run("u1", "t1", "owner@example.invalid", "Dona", "fixture");
  store.addContact("t1", { name: "Pessoa", email: "pessoa@example.invalid", tag: "Cursos", status: "subscribed", consent: true, source: "fixture" });
  const campaign = store.save("t1", "campaigns", { name: "Curso", status: "draft", subject: "Convite", senderName: "Empresa", senderEmail: "envio@example.invalid", replyTo: "retorno@example.invalid", segment: "Cursos", blocks: [{ id: "b1", type: "text", content: "Olá", url: "", color: "#45354d" }] });
  const now = Date.parse("2026-11-10T12:00:00Z");
  const args = { tenant: "t1", actor: "u1", campaign: campaign.id, purpose: "Curso", windowStart: "2026-11-10T13:00:00Z", windowEnd: "2026-11-10T14:00:00Z", now };
  const review = createCampaignRevision(store, args);
  approveCampaignRevision(store, { ...args, revision: review.id });
  return { store, campaign, input: { tenant: "t1", actor: "u1", campaign: campaign.id, revision: review.id, dueAt: "2026-11-10T10:00:00-03:00", mode: "ses", now } };
}

test("intenção futura é persistida e auditada uma vez sem criar jobs", () => {
  const { store, input } = fixture();
  try {
    const first = createRealScheduleIntent(store, input);
    const retry = createRealScheduleIntent(store, input);
    assert.equal(first.status, "pending_safety_gate");
    assert.equal(first.dueAt, "2026-11-10T13:00:00.000Z");
    assert.equal(first.offset, "-03:00");
    assert.equal(first.id, retry.id);
    assert.equal(retry.idempotent, true);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_intents").get().n, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit").get().n, 1);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get().n, 0);
    assert.equal(store.get("t1", "campaigns", input.campaign).status, "draft");
    assert.throws(() => createRealScheduleIntent(store, { ...input, dueAt: "2026-11-10T13:30:00Z" }), /intenção distinta/);
    assert.throws(() => store.db.exec("UPDATE campaign_schedule_intents SET mode='smtp'"), /imutável/);
    assert.throws(() => store.db.exec("INSERT OR REPLACE INTO campaign_schedule_intents SELECT * FROM campaign_schedule_intents"), /existente/);
  } finally { store.db.close(); }
});

test("duas conexões não confirmam parcial sob lock e repetição é idempotente após reabertura", () => {
  const dir = mkdtempSync(join(tmpdir(), "posta-schedule-"));
  const path = join(dir, "fixture.sqlite");
  const { store, input } = fixture(path);
  const other = createStore(path);
  try {
    store.db.exec("PRAGMA busy_timeout=0");
    other.db.exec("BEGIN IMMEDIATE");
    assert.throws(() => createRealScheduleIntent(store, input));
    other.db.exec("ROLLBACK");
    const first = createRealScheduleIntent(store, input);
    const retried = createRealScheduleIntent(other, input);
    assert.equal(first.id, retried.id);
    assert.equal(retried.idempotent, true);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit").get().n, 1);
    store.db.exec("BEGIN IMMEDIATE");
    assert.throws(() => createRealScheduleIntent(store, input));
    assert.equal(store.db.isTransaction, true);
    store.db.exec("ROLLBACK");
  } finally {
    other.db.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("intenção recusa aprovação inválida, tenant, tempo e manutenção e reverte falha de auditoria", () => {
  const { store, campaign, input } = fixture();
  try {
    for (const changes of [
      { actor: "intruso" }, { tenant: "outro" }, { revision: "inexistente" },
      { dueAt: "2026-11-10T14:00:00Z" }, { dueAt: "2026-11-10T13:00:00" },
      { mode: "local" }, { now: NaN },
    ]) assert.throws(() => createRealScheduleIntent(store, { ...input, ...changes }));
    store.db.prepare("INSERT INTO meta VALUES('posta_maintenance_state','active')").run();
    assert.throws(() => createRealScheduleIntent(store, input), /manutenção/);
    store.db.prepare("DELETE FROM meta WHERE key='posta_maintenance_state'").run();
    store.db.exec("CREATE TRIGGER audit_injected_failure BEFORE INSERT ON campaign_schedule_audit BEGIN SELECT RAISE(ABORT,'fixture'); END");
    assert.throws(() => createRealScheduleIntent(store, input));
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_intents").get().n, 0);
    store.db.exec("DROP TRIGGER audit_injected_failure");
    store.save("t1", "campaigns", { ...campaign, subject: "Alterado" }, campaign.id);
    assert.throws(() => createRealScheduleIntent(store, input), /aprovação/i);
    assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit").get().n, 0);
  } finally { store.db.close(); }
});

test("schema candidato recusa escopo e tempos adulterados mesmo com foreign keys desligadas", () => {
  const { store, input } = fixture();
  try {
    const db = store.db;
    db.exec("PRAGMA foreign_keys=OFF; PRAGMA recursive_triggers=OFF");
    const insert = db.prepare("INSERT INTO campaign_schedule_intents VALUES(?,?,?,?,?,?,?,?,?)");
    const valid = ["intent", input.tenant, input.campaign, input.revision, input.mode, "2026-11-10T13:00:00.000Z", "-03:00", input.actor, "2026-11-10T12:00:00.000Z"];
    for (const [index, value] of [[1, "outro"], [3, "outra"], [5, "2026-11-10T14:00:00.000Z"], [5, "2026-11-10T24:59:59.000Z"], [6, "+24:00"], [7, "outro"]]) {
      const bad = [...valid]; bad[index] = value;
      assert.throws(() => insert.run(...bad));
    }
    insert.run(...valid);
    assert.throws(() => db.prepare("INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)").run("audit", "intent", "outro", input.campaign, input.actor, "create", valid[8]), /Escopo/);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM campaign_schedule_audit").get().n, 0);
  } finally { store.db.close(); }
});

test("cancelamento é idempotente, auditado e permite nova intenção sem jobs", () => {
  const {store,input}=fixture();
  try {
    const first=createRealScheduleIntent(store,input);
    const args={tenant:input.tenant,actor:input.actor,campaign:input.campaign,id:first.id,now:input.now+1000};
    assert.equal(cancelRealScheduleIntent(store,args).idempotent,false);
    assert.equal(cancelRealScheduleIntent(store,args).idempotent,true);
    assert.equal(listRealScheduleIntents(store,args)[0].status,'cancelled');
    assert.throws(()=>store.db.exec("DELETE FROM campaign_schedule_audit"),/imutável/);
    const second=createRealScheduleIntent(store,{...input,now:input.now+2000});
    assert.notEqual(second.id,first.id);
    assert.deepEqual(listRealScheduleIntents(store,args).map(x=>x.status).sort(),['cancelled','pending_safety_gate']);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM campaign_schedule_audit').get().n,3);
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM jobs').get().n,0);
  } finally {store.db.close();}
});

test('histórico sem evento de criação falha fechado e não inventa auditoria', () => {
  const {store,input}=fixture();
  try {
    const db=store.db;
    db.exec('PRAGMA foreign_keys=OFF; PRAGMA recursive_triggers=OFF');
    db.prepare('INSERT INTO campaign_schedule_intents VALUES(?,?,?,?,?,?,?,?,?)').run('partial',input.tenant,input.campaign,input.revision,input.mode,'2026-11-10T13:00:00.000Z','-03:00',input.actor,'2026-11-10T12:00:00.000Z');
    assert.throws(()=>createRealScheduleIntent(store,input),/inconsistente/);
    assert.throws(()=>cancelRealScheduleIntent(store,{...input,id:'partial'}),/inconsistente/);
    const result=listRealScheduleIntents(store,input);
    assert.equal(result[0].status,'audit_inconsistent');
    assert.equal(result[0].approvalState,'unavailable');
    assert.equal(db.prepare('SELECT count(*) n FROM campaign_schedule_audit').get().n,0);
  } finally {store.db.close();}
});

test('listagem deriva invalidação e expiração sem criar jobs nem alterar histórico', () => {
  const {store,input,campaign}=fixture();
  try {
    const created=createRealScheduleIntent(store,input);
    const list=(now)=>listRealScheduleIntents(store,{...input,now})[0];
    assert.equal(list(input.now).approvalState,'current');
    assert.equal(list(Date.parse('2026-11-10T14:00:00Z')).approvalState,'expired');
    store.save(input.tenant,'campaigns',{...campaign,subject:'alterado'},campaign.id);
    assert.equal(list(input.now).approvalState,'invalidated');
    assert.equal(list(input.now).status,'pending_safety_gate');
    assert.equal(store.db.prepare('SELECT count(*) n FROM campaign_schedule_audit').get().n,1);
    assert.equal(store.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
    assert.equal(created.status,'pending_safety_gate');
  } finally {store.db.close();}
});

test('listagem identifica materialização ou tentativa divergente sem ocultar inconsistência', () => {
  for (const scenario of ['material-scope', 'material-cancelled', 'material-count', 'attempt-scope']) {
    const {store,input}=fixture();
    try {
      const intent=createRealScheduleIntent(store,input), db=store.db;
      db.exec('CREATE TABLE campaign_schedule_materializations(intent_id TEXT PRIMARY KEY,tenant TEXT,campaign TEXT,revision TEXT,mode TEXT,job_count INTEGER,created_at TEXT); CREATE TABLE campaign_schedule_auto_attempts(intent_id TEXT PRIMARY KEY,tenant TEXT,campaign TEXT,created_at TEXT)');
      if (scenario==='material-cancelled') cancelRealScheduleIntent(store,{...input,id:intent.id});
      if (scenario==='attempt-scope') db.prepare('INSERT INTO campaign_schedule_auto_attempts VALUES(?,?,?,?)').run(intent.id,'other',input.campaign,new Date(input.now).toISOString());
      else db.prepare('INSERT INTO campaign_schedule_materializations VALUES(?,?,?,?,?,?,?)').run(intent.id,scenario==='material-scope'?'other':input.tenant,input.campaign,input.revision,input.mode,scenario==='material-count'?0:1,new Date(input.now).toISOString());
      const listed=listRealScheduleIntents(store,input)[0];
      assert.equal(listed.status,'audit_inconsistent',scenario);
      assert.equal(listed.approvalState,'unavailable',scenario);
      const stored=db.prepare('SELECT * FROM campaign_schedule_intents WHERE id=?').get(intent.id);
      assert.throws(()=>requireConsistentScheduleAudit(db,stored),/inconsistente/,scenario);
      assert.throws(()=>cancelRealScheduleIntent(store,{...input,id:intent.id}),/inconsistente/,scenario);
      assert.throws(()=>createRealScheduleIntent(store,input),/inconsistente/,scenario);
    } finally { store.db.close(); }
  }
});


test('operação fechada antes do POST bloqueia escrita tardia e vincula payload',()=>{
 const {store,input}=fixture();
 try {
  store.db.exec(SCHEDULE_OPERATIONS_SCHEMA_SQL);
  const args={tenant:input.tenant,actor:input.actor,campaign:input.campaign,operationId:'cc820e3c-5eb1-41c4-b63e-7049e8bcbdee',now:input.now,payload:{action:'create',revision:input.revision,dueAt:input.dueAt,mode:input.mode}};
  assert.throws(()=>inspectScheduleOperation(store,args),/não encontrada/);
  assert.equal(closeScheduleOperation(store,args).state,'closed');
  assert.equal(executeScheduleOperation(store,args).state,'closed');
  assert.throws(()=>executeScheduleOperation(store,{...args,payload:{...args.payload,mode:'smtp'}}),/outro pedido/);
  assert.throws(()=>inspectScheduleOperation(store,{...args,tenant:'other'}),/indisponível/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM campaign_schedule_intents').get().n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
 } finally {store.db.close();}
});

test('operação concluída reconcilia sem repetição e cancelamento tem chave própria',()=>{
 const {store,input}=fixture();
 try {
  store.db.exec(SCHEDULE_OPERATIONS_SCHEMA_SQL);
  const args={tenant:input.tenant,actor:input.actor,campaign:input.campaign,operationId:'cc820e3c-5eb1-41c4-b63e-7049e8bcbdee',now:input.now,payload:{action:'create',revision:input.revision,dueAt:input.dueAt,mode:input.mode}};
  const first=executeScheduleOperation(store,args);
  assert.equal(first.state,'completed'); assert.deepEqual(executeScheduleOperation(store,args),first);
  assert.deepEqual(inspectScheduleOperation(store,args),first);
  assert.deepEqual(closeScheduleOperation(store,args),first);
  const cancel={...args,operationId:'cc820e3c-5eb1-41c4-b63e-7049e8bcbdef',now:input.now+1000,payload:{action:'cancel',intentId:first.result.id}};
  assert.equal(executeScheduleOperation(store,cancel).result.status,'cancelled');
  assert.equal(store.db.prepare('SELECT count(*) n FROM campaign_schedule_audit').get().n,2);
  assert.equal(store.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
  assert.throws(()=>store.db.exec('DELETE FROM campaign_schedule_operations'),/imutável/);
 } finally {store.db.close();}
});


test('dois processos serializam fechamento e POST tardio sem escrita após tombstone',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'posta-op-race-')); const path=join(dir,'race.sqlite');
 const {store,input}=fixture(path); store.db.exec(SCHEDULE_OPERATIONS_SCHEMA_SQL); store.db.close();
 const args={tenant:input.tenant,actor:input.actor,campaign:input.campaign,operationId:'cc820e3c-5eb1-41c4-b63e-7049e8bcbdee',now:input.now,payload:{action:'create',revision:input.revision,dueAt:input.dueAt,mode:input.mode}};
 const script=`import {createStore} from './server/db.mjs'; import {executeScheduleOperation,closeScheduleOperation} from './server/campaign-schedule-intents.mjs'; const s=createStore(process.argv[1]);s.db.exec('PRAGMA busy_timeout=5000');try {const args=JSON.parse(process.argv[2]);process.stdout.write(JSON.stringify((process.argv[3]==='close'?closeScheduleOperation:executeScheduleOperation)(s,args)));} finally {s.db.close();}`;
 try {
  const run=promisify(execFile);
  const outcomes=await Promise.all(['close','execute'].map(kind=>run(process.execPath,['--input-type=module','-e',script,path,JSON.stringify(args),kind],{cwd:process.cwd(),timeout:10000})));
  const rows=outcomes.map(x=>JSON.parse(x.stdout));
  assert.equal(rows[0].state,rows[1].state); assert.ok(['closed','completed'].includes(rows[0].state));
  const check=createStore(path);
  try {
   assert.equal(check.db.prepare('SELECT count(*) n FROM campaign_schedule_intents').get().n,rows[0].state==='completed'?1:0);
   assert.equal(check.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
   assert.equal(executeScheduleOperation(check,args).state,rows[0].state);
  } finally {check.db.close();}
 } finally {rmSync(dir,{recursive:true,force:true});}
});

test('abertura aguarda uma escrita concorrente antes de inicializar o schema', async () => {
 const dir=mkdtempSync(join(tmpdir(),'posta-open-lock-')); const path=join(dir,'db.sqlite');
 const {store}=fixture(path);
 let child;
 try {
  store.db.prepare("DELETE FROM meta WHERE key='signing_key'").run();
  store.db.exec('BEGIN IMMEDIATE');
  const script=`import {createStore} from './server/db.mjs'; process.stdout.write('starting\\n'); const s=createStore(process.argv[1]); s.db.close(); process.stdout.write('opened\\n');`;
  child=spawn(process.execPath,['--input-type=module','-e',script,path],{cwd:process.cwd(),stdio:['ignore','pipe','pipe']});
  let output=''; let errors='';
  child.stdout.on('data', chunk => { output+=chunk; });
  child.stderr.on('data', chunk => { errors+=chunk; });
  const exited=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  await new Promise((resolve,reject)=>{child.stdout.once('data',resolve);child.once('error',reject);child.once('close',()=>reject(new Error('child exited before starting')));});
  await new Promise(resolve=>setTimeout(resolve,200));
  assert.equal(child.exitCode,null,errors);
  store.db.exec('COMMIT');
  assert.equal(await exited,0,errors);
  assert.match(output,/opened/);
 } finally {
  if (store.db.isTransaction) store.db.exec('ROLLBACK');
  if (child && child.exitCode===null) child.kill();
  store.db.close(); rmSync(dir,{recursive:true,force:true});
 }
});

test('fechamento de cancelamento preserva intenção mesmo com POST atrasado',()=>{
 const {store,input}=fixture();
 try {
  store.db.exec(SCHEDULE_OPERATIONS_SCHEMA_SQL);
  const intent=createRealScheduleIntent(store,input);
  const args={tenant:input.tenant,actor:input.actor,campaign:input.campaign,operationId:'cc820e3c-5eb1-41c4-b63e-7049e8bcbdee',now:input.now+1000,payload:{action:'cancel',intentId:intent.id}};
  assert.equal(closeScheduleOperation(store,args).state,'closed');
  assert.equal(executeScheduleOperation(store,args).state,'closed');
  assert.equal(store.db.prepare('SELECT count(*) n FROM campaign_schedule_audit').get().n,1);
  assert.equal(listRealScheduleIntents(store,input)[0].status,'pending_safety_gate');
 } finally {store.db.close();}
});

test('rejeição de negócio é terminal e não deixa intenção parcial',()=>{
 const {store,input}=fixture();
 try {
  store.db.exec(SCHEDULE_OPERATIONS_SCHEMA_SQL);
  const args={tenant:input.tenant,actor:input.actor,campaign:input.campaign,operationId:'cc820e3c-5eb1-41c4-b63e-7049e8bcbdee',now:input.now,payload:{action:'create',revision:input.revision,dueAt:'2026-11-10T14:00:00Z',mode:input.mode}};
  const rejected=executeScheduleOperation(store,args);
  assert.equal(rejected.state,'rejected');assert.equal(rejected.result.status,400);
  assert.deepEqual(executeScheduleOperation(store,args),rejected);
  assert.deepEqual(closeScheduleOperation(store,args),rejected);
  assert.equal(store.db.prepare('SELECT count(*) n FROM campaign_schedule_intents').get().n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM jobs').get().n,0);
 } finally {store.db.close();}
});
