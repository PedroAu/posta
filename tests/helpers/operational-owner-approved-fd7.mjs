import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {closeSync} from 'node:fs';
import {createInterface} from 'node:readline';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {closeOperationalDomainChannel,loadOperationalDomainSocketFixture} from '../../server/intake/operational-domain-channel.mjs';

const marker = 'FD7 approved owner journal verified';
const session = 'a'.repeat(64);
const campaign = 'owner-only';
const owner = 'owner@example.invalid';

// Keep node:test's own descriptors untouched. The coordinator inherits FD7,
// then passes the peer to the existing application process as its FD7.
function isolated(script) {
  const child = spawnSync('python3',['-I','-B','-c',`
import fcntl, os, socket, sys
left, right = socket.socketpair()
for endpoint in (left, right):
    endpoint.setblocking(False)
copies = [fcntl.fcntl(s, fcntl.F_DUPFD_CLOEXEC, 64) for s in (left, right)]
left.close()
right.close()
for source, target in zip(copies, (7, 27)):
    os.dup2(source, target, inheritable=True)
os.environ.pop('NODE_TEST_CONTEXT', None)
os.execv(sys.argv[1], sys.argv[1:])
`,process.execPath,'--test-name-pattern=^FD7 review, approval',fileURLToPath(script)],{
    env:{...process.env,NODE_ENV:'test',POSTA_TEST_SLICE:'1',POSTA_OWNER_FD7_CHILD:'1'},
    timeout:120000,encoding:'utf8',
  });
  assert.equal(child.status,0,child.stderr+child.stdout);
  assert.ok(child.stdout.includes(marker),child.stdout);
}

function seed(db) {
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(session,'actor',Date.now()+300000);
  db.exec("INSERT INTO intake_subscription_epochs VALUES('tenant','owner-contact','owner-epoch','Cursos',1)");
  // The schedule fixture already approved a different campaign. This new
  // private draft starts with no revision, approval, job or receipt.
  db.prepare(`INSERT INTO entities(id,tenant,kind,data,created)
    SELECT ?,tenant,kind,json_set(data,'$.segment','Teste','$.subject','Revisão privada'),created
    FROM entities WHERE tenant='tenant' AND kind='campaigns' AND id='campaign'`).run(campaign);
}

export async function exerciseApprovedOwner(t,start,script) {
  if (process.env.POSTA_OWNER_FD7_CHILD !== '1') return isolated(script);
  const coordinator = loadOperationalDomainSocketFixture('coordinator');
  const fd7 = {coordinator,close:() => closeOperationalDomainChannel(coordinator)};
  const {commands,read,f} = await start(t,{privateSender:true,fd7,seed});
  const child = spawn(process.execPath,[fileURLToPath(new URL('./operational-campaign-revision-fd7-child.mjs',import.meta.url)),
    'application','inspect'],{stdio:['pipe','pipe','inherit','ignore','ignore','ignore','ignore',27]});
  closeSync(27);
  const exit = once(child,'exit');
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(()=>child.kill('SIGKILL'),5000);
    try { assert.deepEqual(await exit,[0,null]); } finally { clearTimeout(timer); }
  });
  const lines = createInterface({input:child.stdout});
  const {value:origin} = await lines[Symbol.asyncIterator]().next();
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/);
  async function post(action,body,id=randomUUID()) {
    const path = action === 'send' ? 'send-test' : 'revision-operations/'+id;
    const response = await fetch(origin+'/api/campaigns/'+campaign+'/'+path,{
      method:'POST',headers:{cookie:'posta_session='+session,origin,connection:'close','content-type':'application/json',
        'x-posta-operation-id':id},body:JSON.stringify(body),signal:AbortSignal.timeout(45000),
    });
    assert.equal(response.headers.get('cache-control'),'no-store');
    assert.equal(response.headers.get('x-posta-operation-id'),id);
    return {status:response.status,body:await response.json()};
  }
  const payload = {email:owner,confirmName:'Curso'};
  const now = Date.now();
  const review = {action:'review',purpose:'Cursos',windowStart:new Date(now-60000).toISOString(),
    windowEnd:new Date(now+3600000).toISOString()};
  const reviewId = randomUUID(), approvalId = randomUUID(), sendId = randomUUID();
  assert.equal((await post('send',payload)).status,409);
  const created = await post('review',review,reviewId);
  assert.equal(created.status,201,JSON.stringify(created));
  assert.deepEqual(await post('review',review,reviewId),created);
  assert.equal((await post('send',payload)).status,409);
  assert.equal(commands.length,0);
  assert.deepEqual(read().jobs,[]);
  assert.deepEqual(read().attempts,[]);
  const approval = {action:'approve',revision:created.body.id};
  const approved = await post('approve',approval,approvalId);
  assert.equal(approved.status,200,JSON.stringify(approved));
  assert.equal(approved.body.idempotent,false);
  assert.equal(approved.body.revision,created.body.id);
  assert.deepEqual(await post('approve',approval,approvalId),approved);
  const accepted = await post('send',payload,sendId);
  assert.equal(accepted.status,201,JSON.stringify(accepted));
  const rows = read();
  assert.deepEqual(accepted.body,{status:'accepted',email:owner,id:rows.jobs[0].id});
  assert.equal(rows.jobs.length,1);
  assert.equal(rows.attempts.length,1);
  assert.equal(rows.attempts[0].state,'accepted');
  assert.equal(rows.jobs[0].provider_id,'synthetic-private-id');
  assert.equal(rows.leases,0);
  assert.deepEqual(rows.operations.map(row=>[row.operation_id,row.state]),[[sendId,'closed']]);
  assert.deepEqual(rows.history,['campaign-revision','campaign-revision','owner-test-prepare','owner-test-finish']);
  assert.deepEqual(f.confirmedOperationCounts(),{schedule:0,other:4,total:4});
  const db = new DatabaseSync(f.mainPath,{readOnly:true});
  try {
    const receipts = db.prepare(`SELECT r.operation_id,r.revision_id,r.approval_id,r.status FROM campaign_revision_receipts r
      JOIN posta_freshness_log j ON j.operation_id=r.authority_id
      WHERE r.campaign=? AND r.tenant='tenant' AND r.actor='actor' ORDER BY j.position`).all(campaign);
    assert.deepEqual(receipts.map(row=>[row.operation_id,row.revision_id,row.approval_id,row.status]),[
      [reviewId,created.body.id,null,201],[approvalId,created.body.id,approved.body.id,200],
    ]);
  } finally { db.close(); }
  assert.equal(commands.length,1);
  const [{before,input,held}] = commands;
  assert.equal(held,true);
  assert.deepEqual(before.history,rows.history.slice(0,3));
  assert.equal(before.attempts[0].state,'prepared');
  assert.deepEqual(input.Destination,{ToAddresses:[owner]});
  assert.equal(input.Content.Simple.Subject.Data,'[TESTE INTERNO] Revisão privada');
  assert.equal(input.EmailTags.find(tag=>tag.Name==='posta_job').Value,rows.jobs[0].id);
  assert.equal(input.EmailTags.find(tag=>tag.Name==='posta_attempt').Value,rows.attempts[0].attempt_id);
  for (const id of [sendId,randomUUID()]) assert.equal((await post('send',payload,id)).status,409);
  assert.deepEqual(read(),rows);
  assert.equal(commands.length,1);
  console.log(marker);
}
