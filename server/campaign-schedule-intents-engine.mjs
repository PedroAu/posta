import { randomUUID, createHash } from "node:crypto";
import { normalizeScheduledInstant } from "./campaign-approval-contract.mjs";
import { maintenanceActive } from "./maintenance.mjs";

export function createScheduleIntentOperations(inspectCampaignApproval) {

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (value) => typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= 512;

// A partial or forged history is never repaired by inventing an actor.
function auditIsConsistent(db, intent) {
  const rows=db.prepare("SELECT * FROM campaign_schedule_audit WHERE intent_id=?").all(intent.id);
  const creates=rows.filter(x=>x.action==='create');
  const cancels=rows.filter(x=>x.action==='cancel');
  return rows.length===creates.length+cancels.length && creates.length===1 && cancels.length<=1 &&
    creates[0].tenant===intent.tenant && creates[0].campaign===intent.campaign && creates[0].actor===intent.actor && creates[0].created_at===intent.created_at &&
    cancels.every(x=>x.tenant===intent.tenant && x.campaign===intent.campaign && typeof x.actor==='string' && x.actor.length>0 && typeof x.created_at==='string' && x.created_at>=intent.created_at);
}
function historyIsConsistent(db, intent, hasMaterializations, hasAttempts) {
  if (!auditIsConsistent(db,intent)) return false;
  const materialization=hasMaterializations ? db.prepare('SELECT * FROM campaign_schedule_materializations WHERE intent_id=?').get(intent.id) : null;
  const attempt=hasAttempts ? db.prepare('SELECT * FROM campaign_schedule_auto_attempts WHERE intent_id=?').get(intent.id) : null;
  const cancelled=!!db.prepare("SELECT 1 FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'").get(intent.id);
  return (!materialization || (materialization.tenant===intent.tenant && materialization.campaign===intent.campaign && materialization.revision===intent.revision && materialization.mode===intent.mode && Number.isSafeInteger(materialization.job_count) && materialization.job_count>0 && !cancelled)) &&
    (!attempt || (attempt.tenant===intent.tenant && attempt.campaign===intent.campaign));
}
function requireConsistentScheduleAudit(db,intent) {
  const hasMaterializations=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_materializations'").get();
  const hasAttempts=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_auto_attempts'").get();
  if (!historyIsConsistent(db,intent,hasMaterializations,hasAttempts)) throw fail(409,"Histórico de agendamento inconsistente; reconciliação necessária.");
}

// Authenticated application composition may persist intents; the scheduler and
// worker never consume these rows. `actor` and `tenant` must be derived from an
// authenticated session by trusted composition, never directly from a body.
// A stored intent is not an instruction to send and cannot bypass gates.
function createLocked(store, { tenant, actor, campaign, revision, dueAt, mode, now = Date.now() }) {
  const db = store?.db;
  if (!db || db.isTransaction !== true || ![tenant, actor, campaign, revision].every(text) || !["ses", "smtp"].includes(mode)) {
    throw fail(400, "Intenção de agendamento inválida.");
  }
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw fail(503, "Relógio indisponível.");
    if (maintenanceActive(db)) throw fail(503, "Posta em manutenção.");
    if (!db.prepare("SELECT 1 FROM users WHERE id=? AND tenant=?").get(actor, tenant)) throw fail(403, "Ator indisponível.");
    const current = store.get(tenant, "campaigns", campaign);
    if (!current) throw fail(404, "Campanha não encontrada.");
    if (current.status !== "draft") throw fail(409, "Somente rascunhos podem ser agendados.");
    const review = inspectCampaignApproval(store, { tenant, campaign, revision, now });
    if (!review.current || !review.approval || review.approval.invalidated_at || review.invalidatedAt || review.windowState === "expired") {
      throw fail(409, "Aprovação inválida ou expirada.");
    }
    let normalized;
    try { normalized = normalizeScheduledInstant({ dueAt, windowStart: review.window.windowStart, windowEnd: review.window.windowEnd, now }); }
    catch { throw fail(400, "Horário fora da janela aprovada ou inválido."); }
    const history = db.prepare('SELECT * FROM campaign_schedule_intents WHERE tenant=? AND campaign=?').all(tenant, campaign);
    for (const item of history) requireConsistentScheduleAudit(db,item);
    const existing = db.prepare("SELECT * FROM campaign_schedule_intents i WHERE tenant=? AND campaign=? AND NOT EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='cancel')").get(tenant, campaign);
    if (existing) {
      if (existing.revision !== revision || existing.mode !== mode || existing.due_at !== normalized.dueAt || existing.input_offset !== normalized.offset || existing.actor !== actor) {
        throw fail(409, "Já existe uma intenção distinta para esta campanha.");
      }
      return { id: existing.id, dueAt: existing.due_at, offset: existing.input_offset, mode: existing.mode, revision: existing.revision, status: "pending_safety_gate", idempotent: true };
    }
    const id = randomUUID(), createdAt = new Date(now).toISOString();
    db.prepare("INSERT INTO campaign_schedule_intents VALUES(?,?,?,?,?,?,?,?,?)").run(id, tenant, campaign, revision, mode, normalized.dueAt, normalized.offset, actor, createdAt);
    db.prepare("INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)").run(randomUUID(), id, tenant, campaign, actor, "create", createdAt);
    return { id, dueAt: normalized.dueAt, offset: normalized.offset, mode, revision, status: "pending_safety_gate", idempotent: false };
}


function createRealScheduleIntent(store, input) { return scheduleTransaction(store, () => createLocked(store, input)); }

function listRealScheduleIntents(store, { tenant, campaign, now=Date.now() }) {
  const db=store.db;
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime()) || db.isTransaction !== false) throw fail(503,"Inspeção indisponível.");
  db.exec('BEGIN');
  try {
    const hasMaterializations=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_materializations'").get();
    const hasAttempts=!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_auto_attempts'").get();
    const campaignAttemptState=hasAttempts ? (db.prepare('SELECT 1 FROM campaign_schedule_auto_attempts WHERE tenant=? AND campaign=? LIMIT 1').get(tenant,campaign) ? 'recorded' : 'none') : 'unavailable';
    const materialized=hasMaterializations ? "WHEN EXISTS(SELECT 1 FROM campaign_schedule_materializations m WHERE m.intent_id=i.id AND m.tenant=i.tenant AND m.campaign=i.campaign AND m.revision=i.revision AND m.mode=i.mode) THEN 'materialized'" : "";
    const attempted=hasAttempts ? "WHEN EXISTS(SELECT 1 FROM campaign_schedule_auto_attempts x WHERE x.intent_id=i.id AND x.tenant=i.tenant AND x.campaign=i.campaign) THEN 'awaiting_reconciliation'" : "";
    const result=db.prepare(`SELECT i.*, CASE WHEN EXISTS(SELECT 1 FROM campaign_schedule_audit a WHERE a.intent_id=i.id AND a.action='cancel') THEN 'cancelled' ${materialized} ${attempted} ELSE 'pending_safety_gate' END AS status FROM campaign_schedule_intents i WHERE i.tenant=? AND i.campaign=? ORDER BY i.created_at DESC, i.id DESC`).all(tenant,campaign).map(i=>{
      const consistent=historyIsConsistent(db,i,hasMaterializations,hasAttempts);
      let approvalState='unavailable';
      if (consistent) {
        try {
          const review=inspectCampaignApproval(store,{tenant,campaign,revision:i.revision,now});
          approvalState=(!review.current || !review.approval || review.approval.invalidated_at || review.invalidatedAt) ? 'invalidated' : review.windowState === 'expired' ? 'expired' : 'current';
        } catch { approvalState='unavailable'; }
      }
      return {id:i.id,dueAt:i.due_at,offset:i.input_offset,mode:i.mode,revision:i.revision,status:consistent?i.status:'audit_inconsistent',approvalState,campaignAttemptState,createdAt:i.created_at};
    });
    db.exec('COMMIT');
    return result;
  } catch(error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}

function cancelLocked(store, { tenant, actor, campaign, id, now = Date.now() }) {
  const db=store.db;
  if (![tenant,actor,campaign,id].every(text) || !Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime()) || db.isTransaction !== true) throw fail(400, 'Cancelamento inválido.');
    if (maintenanceActive(db)) throw fail(503, 'Posta em manutenção.');
    if (!db.prepare('SELECT 1 FROM users WHERE id=? AND tenant=?').get(actor,tenant)) throw fail(403, 'Ator indisponível.');
    const intent=db.prepare('SELECT * FROM campaign_schedule_intents WHERE id=? AND tenant=? AND campaign=?').get(id,tenant,campaign);
    if (!intent) throw fail(404, 'Intenção não encontrada.');
    requireConsistentScheduleAudit(db,intent);
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='campaign_schedule_materializations'").get() && db.prepare('SELECT 1 FROM campaign_schedule_materializations WHERE intent_id=?').get(id)) throw fail(409,'A intenção já foi materializada; use os controles da fila.');
    const previous=db.prepare("SELECT 1 FROM campaign_schedule_audit WHERE intent_id=? AND action='cancel'").get(id);
    if (!previous) db.prepare('INSERT INTO campaign_schedule_audit VALUES(?,?,?,?,?,?,?)').run(randomUUID(),id,tenant,campaign,actor,'cancel',new Date(now).toISOString());
    return { id, status:'cancelled', idempotent:!!previous };
}


function scheduleTransaction(store, callback) {
  const db=store?.db;
  if (!db || db.isTransaction !== false) throw fail(400,'Transação indisponível.');
  db.exec('BEGIN IMMEDIATE');
  try { const result=callback(); db.exec('COMMIT'); return result; }
  catch(error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}
function cancelRealScheduleIntent(store, input) { return scheduleTransaction(store, () => cancelLocked(store, input)); }

const operationIdValid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
function operationInput({ tenant, actor, campaign, operationId, payload }) {
  if (![tenant,actor,campaign].every(text) || !operationIdValid(operationId) || !payload || typeof payload!=='object' || Array.isArray(payload)) throw fail(400,'Operação inválida.');
  const keys=Object.keys(payload).sort().join(',');
  let values;
  if (payload.action==='create' && keys==='action,dueAt,mode,revision' && text(payload.revision) && text(payload.dueAt) && ['ses','smtp'].includes(payload.mode)) values=['create',payload.revision,payload.dueAt,payload.mode];
  else if (payload.action==='cancel' && keys==='action,intentId' && text(payload.intentId)) values=['cancel',payload.intentId];
  else throw fail(400,'Operação inválida.');
  return {tenant,actor,campaign,operationId,action:payload.action, payloadHash:createHash('sha256').update(JSON.stringify(['schedule-operation-v1',tenant,actor,campaign,...values])).digest('hex'),payload};
}
function checkOwner(db, {tenant,actor,campaign}) {
  if (!db.prepare('SELECT 1 FROM users u JOIN entities e ON e.tenant=u.tenant AND e.kind=? WHERE u.id=? AND u.tenant=? AND e.id=?').get('campaigns',actor,tenant,campaign)) throw fail(404,'Operação indisponível.');
}
function getBoundOperation(db, input) {
  const row=db.prepare('SELECT * FROM campaign_schedule_operations WHERE operation_id=?').get(input.operationId);
  if (!row) return null;
  if (row.tenant!==input.tenant || row.actor!==input.actor || row.campaign!==input.campaign) throw fail(404,'Operação indisponível.');
  if (input.payloadHash && (row.payload_hash!==input.payloadHash || row.action!==input.action)) throw fail(409,'Chave vinculada a outro pedido.');
  return row;
}
function operationResult(row) {
  const base={operationId:row.operation_id,state:row.state};
  return row.result===null ? base : {...base,result:JSON.parse(row.result)};
}
function inspectScheduleOperation(store, input) {
  const db=store.db;
  if (![input.tenant,input.actor,input.campaign].every(text) || !operationIdValid(input.operationId)) throw fail(400,'Operação inválida.');
  checkOwner(db,input);
  const row=getBoundOperation(db,input);
  if (!row) throw fail(404,'Operação não encontrada.');
  return operationResult(row);
}
function closeScheduleOperation(store,args) {
  return scheduleTransaction(store,()=>closeScheduleOperationInTransaction(store,args));
}
function closeScheduleOperationInTransaction(store, args) {
  if (store?.db?.isTransaction !== true) throw fail(503,'Transação indisponível.');
  const input=operationInput(args);
    const db=store.db;
    if (maintenanceActive(db)) throw fail(503,'Posta em manutenção.');
    checkOwner(db,input);
    let row=getBoundOperation(db,input);
    const now=args.now ?? Date.now();
    if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw fail(503,'Relógio indisponível.');
    if (!row) {
      db.prepare('INSERT INTO campaign_schedule_operations VALUES(?,?,?,?,?,?,?,?,?)').run(input.operationId,input.tenant,input.actor,input.campaign,input.action,input.payloadHash,'closed',null,new Date(now).toISOString());
      row=getBoundOperation(db,input);
    }
    return operationResult(row);
}
function executeScheduleOperation(store,args) {
  return scheduleTransaction(store,()=>executeScheduleOperationInTransaction(store,args));
}
function executeScheduleOperationInTransaction(store, args) {
  if (store?.db?.isTransaction !== true) throw fail(503,'Transação indisponível.');
  const input=operationInput(args);
    const db=store.db;
    if (maintenanceActive(db)) throw fail(503,'Posta em manutenção.');
    checkOwner(db,input);
    const existing=getBoundOperation(db,input);
    if (existing) return operationResult(existing);
    const now=args.now ?? Date.now();
    if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw fail(503,'Relógio indisponível.');
    db.prepare('INSERT INTO campaign_schedule_operations VALUES(?,?,?,?,?,?,?,?,?)').run(input.operationId,input.tenant,input.actor,input.campaign,input.action,input.payloadHash,'request',null,new Date(now).toISOString());
    db.exec('SAVEPOINT schedule_work');
    let state='completed', result;
    try {
      result=input.action==='create' ? createLocked(store,{tenant:input.tenant,actor:input.actor,campaign:input.campaign,revision:input.payload.revision,dueAt:input.payload.dueAt,mode:input.payload.mode,now}) : cancelLocked(store,{tenant:input.tenant,actor:input.actor,campaign:input.campaign,id:input.payload.intentId,now});
      db.exec('RELEASE schedule_work');
    } catch(error) {
      db.exec('ROLLBACK TO schedule_work; RELEASE schedule_work');
      if (!Number.isInteger(error?.status) || error.status<400 || error.status>=500) throw error;
      state='rejected'; result={status:error.status,error:error.message};
    }
    db.prepare('UPDATE campaign_schedule_operations SET state=?,result=? WHERE operation_id=?').run(state,JSON.stringify(result),input.operationId);
    return operationResult(getBoundOperation(db,input));
}

function inspectBoundScheduleOperation(store,args) {
  const input=operationInput(args);
  checkOwner(store.db,input);
  const row=getBoundOperation(store.db,input);
  return row ? operationResult(row) : null;
}
return Object.freeze({createRealScheduleIntent,cancelRealScheduleIntent,listRealScheduleIntents,executeScheduleOperation,inspectScheduleOperation,closeScheduleOperation,requireConsistentScheduleAudit,executeScheduleOperationInTransaction,closeScheduleOperationInTransaction,inspectBoundScheduleOperation});
}
