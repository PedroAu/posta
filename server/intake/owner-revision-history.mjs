// Closed reconstruction only. Both real stores stay read-only. Replay into a
// disposable in-memory copy of the already authenticated 0019 genesis so that
// each event must explain its own V2 root, including indexes and triggers.
import {createOwnerSessionReplay} from './owner-session-history.mjs';
import {assertOwnerSessionSelection,requireEmptyOwnerSessionGenesis} from './owner-session-snapshot.mjs';
import {canonicalOwnerSessionAnchorBytes} from './owner-session-profile.mjs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {assertOwnerRevisionJournalSelection} from './operational-owner-revision-scope.mjs';
import {captureOwnerRevisionLiveSelection} from './owner-revision-selection.mjs';
import {canonicalMainCheckpointV2AnchorBytes} from './main-checkpoint-v2-anchor.mjs';
import {inspectMainCheckpointV2Catalogue} from './main-checkpoint-v2.mjs';
import {campaignApprovalSql} from '../campaign-approvals-engine.mjs';
import {campaignRevisionOperationIdValid} from '../campaign-revision-write-contract.mjs';
import {campaignRevisionReceiptSql, describeCampaignRevisionReceiptRequest,
  executeCampaignRevisionReceiptInTransaction} from '../campaign-revision-receipts.mjs';
import {campaignRevisionAuthorityId} from '../campaign-revision-authority.mjs';
import {operationalAuthAuthorityId,operationalLogoutFingerprint} from './operational-auth-domain.mjs';
import {operationalScheduleStore} from './operational-schedule-domain.mjs';
import {campaignRevisionFixtureKind} from './operational-campaign-revision-fixture.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from './main-checkpoint-v2-gateway.mjs';
import {checkpointBusinessCatalogueHashV2} from './stage-revision-identity-schema-v2.mjs';

const fail = () => { throw new Error('Histórico da revisão indisponível.'); };
const quote = name => {
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(name)) fail();
  return '"'+name+'"';
};
function time(value) {
  const now = Date.parse(value);
  if (!Number.isSafeInteger(now) || new Date(now).toISOString() !== value) fail();
  return now;
}

// Never accept application SQL or replay a candidate schema. The caller has
// audited the archived journal, ledger, catalogue, capture and tree schemas.
// Copy without firing triggers, then re-open against the signed genesis root.
function copyGenesis(source,db,selection,assertFence) {
  if (!(source instanceof DatabaseSync) || !source.isTransaction ||
      source.prepare('PRAGMA query_only').get().query_only !== 1 ||
      checkpointBusinessCatalogueHashV2(source) !== selection.catalogueSha256) fail();
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA foreign_keys=OFF; BEGIN');
  const catalogue = source.prepare('SELECT type,name,sql FROM main.sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid').all();
  for (const {type,name,sql} of catalogue) {
    if (type !== 'table') continue;
    assertFence();
    if (!sql.startsWith('CREATE TABLE ')) fail();
    db.prepare(sql).run();
    const table = quote(name);
    const columns = source.prepare(`PRAGMA main.table_xinfo(${table})`).all().filter(c => !c.hidden).map(c => quote(c.name));
    const read = source.prepare(`SELECT ${columns.join(',')} FROM main.${table} NOT INDEXED`);
    read.setReadBigInts(true);
    read.setReturnArrays(true);
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
    let count = 0;
    for (const values of read.iterate()) {
      if (++count % 128 === 0) assertFence();
      insert.run(...values);
    }
  }
  for (const {type,sql} of catalogue) {
    if (type === 'table') continue;
    if (!['index','trigger','view'].includes(type) || !/^CREATE (?:UNIQUE )?(?:INDEX|TRIGGER|VIEW) /i.test(sql)) fail();
    db.prepare(sql).run();
  }
  db.exec('COMMIT; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN');
}

function authEvents(db,anchor) {
  const events = new Map();
  for (const [operation,table] of [['auth.login','login_operations'],['auth.logout','logout_operations']]) {
    for (const row of db.prepare(`SELECT * FROM ${table} NOT INDEXED`).iterate()) {
      const id = operationalAuthAuthorityId(anchor,{operation,operationId:row.operation_id});
      if (events.has(id)) fail();
      events.set(id,{operation,row});
    }
  }
  return events;
}

function replayAuth(db,event,anchor,selection,key,logins) {
  if (!event || !campaignRevisionOperationIdValid(event.row.operation_id)) fail();
  const {row,operation} = event;
  if (row.user_id !== selection.actor || row.tenant !== selection.tenantId) fail();
  const created = time(row.created);
  if (operation === 'auth.login') {
    // A later revocation can erase a new login token. Do not invent its bytes.
    const fingerprint = createHash('sha256').update(JSON.stringify(['posta/login-request/v1',anchor.ownerEmail])).digest('hex');
    if (row.state !== 'active' || !/^[0-9a-f]{64}$/.test(row.session_token) ||
        !Number.isSafeInteger(row.expires) || row.expires <= created || row.request_fingerprint !== fingerprint) fail();
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(row.session_token,row.user_id,row.expires);
    db.prepare("INSERT INTO login_operations VALUES(?,?,?,?,?,'active',?,?)")
      .run(row.operation_id,row.tenant,row.user_id,fingerprint,row.session_token,row.expires,row.created);
    logins.push({created,expires:row.expires});
  } else {
    const tokens = db.prepare('SELECT token FROM sessions WHERE user=?').all(selection.actor).filter(({token}) =>
      operationalLogoutFingerprint({session:token},anchor.authFingerprintKeyId,key).value === row.request_fingerprint);
    if (tokens.length !== 1) fail();
    db.prepare('DELETE FROM sessions WHERE token=?').run(tokens[0].token);
    db.prepare('INSERT INTO logout_operations VALUES(?,?,?,?,?)')
      .run(row.operation_id,row.request_fingerprint,row.tenant,row.user_id,row.created);
    db.prepare("INSERT INTO logout_operation_keys VALUES(?,?,'confirmed')").run(row.operation_id,anchor.authFingerprintKeyId);
  }
}

// Only generated UUIDs are supplied from history. Everything else, including
// eligibility, idempotency, invalidations, member bindings and receipt digest,
// is recomputed by the same transactional engine against the previous image.
function replayRevision(db,active,id,selection,logins) {
  const row = active.prepare('SELECT * FROM campaign_revision_receipts WHERE authority_id=?').get(id);
  const {installationId,storeId,tenantId:tenant,actor,campaign} = selection;
  if (!row || row.tenant !== tenant || row.actor !== actor || row.campaign !== campaign ||
      campaignRevisionAuthorityId(installationId,storeId,tenant,actor,campaign,row.operation_id) !== id) fail();
  const now = time(row.finished_at);
  // Receipts identify the principal but not a particular cookie. At least
  // one prior login of this generation must cover the recorded operation.
  if (!logins.some(login => login.created <= now && now < login.expires)) fail();
  if (row.status === 404 || row.status === 409) {
    // Negative receipts do not persist request bytes. They may account only
    // for their own insert, never an approval, invalidation or revision.
    db.prepare(campaignRevisionReceiptSql.insert).run(tenant,actor,campaign,row.operation_id,id,row.action,
      row.request_digest,row.finished_at,row.status,null,null,null,row.reject_code);
    return;
  }
  const review = row.action === 'review';
  if (!campaignRevisionOperationIdValid(row.revision_id) || (!review && !campaignRevisionOperationIdValid(row.approval_id))) fail();
  const payload = review ? {...JSON.parse(active.prepare(campaignApprovalSql.revision)
    .get(tenant,campaign,row.revision_id).payload).window,action:'review'} : {action:'approve',revision:row.revision_id};
  const request = {installationId,storeId,tenant,actor,campaign,operationId:row.operation_id,payload};
  if (describeCampaignRevisionReceiptRequest(request).requestDigest !== row.request_digest) fail();
  const generated = new Map();
  const store = operationalScheduleStore({
    get isTransaction() { return db.isTransaction; },
    exec(sql) { db.exec(sql); },
    prepare(sql) {
      const statement = db.prepare(sql);
      if (sql === campaignRevisionReceiptSql.insert) return {run(...values) {
        // The engine also uses its new UUID in the receipt foreign key.
        for (const index of [9,10]) if (generated.has(values[index])) values[index] = generated.get(values[index]);
        return statement.run(...values);
      }};
      if (sql !== campaignApprovalSql.insertRevision && sql !== campaignApprovalSql.insertApproval) return statement;
      const recorded = sql === campaignApprovalSql.insertRevision ? row.revision_id : row.approval_id;
      return {run(uuid,...values) { generated.set(uuid,recorded); return statement.run(recorded,...values); }};
    },
  });
  if (executeCampaignRevisionReceiptInTransaction(store,request,now).status !== row.status) fail();
}

export function verifyOwnerRevisionHistory(archive,config,anchor,session,input,authKey) {
  return replay(archive,config,anchor,session,input,authKey);
}

export function verifyOwnerSessionHistory(archive,config,session,input,profile) {
  const live = captureOwnerRevisionLiveSelection(input);
  const anchor = assertOwnerSessionSelection(profile,live);
  requireEmptyOwnerSessionGenesis(archive,profile);
  return replay(archive,config,anchor,session,live,undefined,profile);
}

function replay(archive,config,anchor,session,input,authKey,profile) {
  const live = captureOwnerRevisionLiveSelection(input);
  const selection = live.archive;
  assertOwnerRevisionJournalSelection(session,live);
  const encode = profile ? canonicalOwnerSessionAnchorBytes : canonicalMainCheckpointV2AnchorBytes;
  if (createHash('sha256').update(encode(anchor)).digest('hex') !== selection.anchorSha256 ||
      inspectMainCheckpointV2Catalogue({...config,db:archive}).schema !== anchor.checkpoint.schemaHash) fail();
  const {db:active,assertFence} = config;
  const db = new DatabaseSync(':memory:');
  let gateway;
  try {
    copyGenesis(archive,db,selection,assertFence);
    let root = anchor.genesis.snapshot;
    gateway = openMainCheckpointV2Gateway({...config,db,expectedRoot:root});
    const references = profile && createOwnerSessionReplay(profile,active);
    const events = references ? null : authEvents(active,anchor), logins = [];
    const log = active.prepare('SELECT operation_id,operation_type,snapshot FROM posta_freshness_log ORDER BY length(position),position');
    for (const {operation_id:id,operation_type:kind,snapshot} of log.iterate()) {
      assertFence();
      if (kind === 'cancel-auth-session' || kind === 'cancel-'+campaignRevisionFixtureKind) {
        if (snapshot !== root) fail();
        continue;
      }
      beginMainCheckpointV2Mutation(gateway,root);
      if (kind === 'auth-session') {
        if (references) references.apply(db,id);
        else replayAuth(db,events.get(id),anchor,selection,authKey,logins);
      } else if (kind === campaignRevisionFixtureKind) {
        replayRevision(db,active,id,selection,references ? references.logins() : logins);
      } else fail();
      root = finishMainCheckpointV2Mutation(gateway).commitment;
      if (root !== snapshot) fail();
    }
    references?.finish();
    assertFence();
    assertOwnerRevisionJournalSelection(session,live);
  } finally {
    try { if (gateway) closeMainCheckpointV2Gateway(gateway); }
    finally { db.close(); }
  }
}
