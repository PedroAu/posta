// Linux socketpairs only. The synthetic authority survives both Node processes.
// Credentials and the synthetic login cookie travel on private IPC, never argv.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {fstatSync,readFileSync,statSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {assertRevisionInspection,holdReader,inspectRequest,isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';

import {inspectOwnerRevisionHead} from '../server/intake/owner-revision-catalogue.mjs';
import {captureOperationalV2AuthorityRequest,buildOperationalV2AuthorityResponse} from '../server/intake/operational-v2-authority-protocol.mjs';

const worker = fileURLToPath(new URL('./helpers/owner-revision-restart.mjs',import.meta.url));
const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py',import.meta.url));

async function run(role, data, handlers) {
  const child = spawn('python3',['-I','-B',launcher,process.execPath,'--no-warnings',worker,role],{
    env:{PATH:process.env.PATH,NODE_ENV:'test',POSTA_TEST_SLICE:'1',INVOCATION_ID:randomBytes(16).toString('hex')},
    stdio:['ignore','pipe','pipe','ipc','pipe','pipe'],serialization:'advanced',detached:true,
  });
  let output = false, result, failure;
  // This detached test group owns the supervisor, coordinator and application.
  // Killing the Python process alone can leave an IPC reader waiting forever.
  let done = false;
  const stop = error => {
    if (done || failure) return;
    failure = error;
    if (child.pid > 1) {
      try { process.kill(-child.pid,'SIGKILL'); }
      catch (signalError) { if (signalError.code !== 'ESRCH') failure = signalError; }
    }
  };
  const timer = setTimeout(() => stop(new Error('isolated worker deadline')),35000);
  const exit = once(child,'close').finally(() => { done = true; clearTimeout(timer); });
  child.stdio[4].on('error',stop);
  child.on('error',stop);
  // Lab-only private channel. The coordinator has no descriptor for this leg.
  const gate = child.stdio[5];
  gate.on('error',stop);
  async function authorize(frame) {
    const ack = once(gate,'data');
    gate.write(JSON.stringify(frame)+'\n');
    const [bytes] = await Promise.race([ack,exit.then(() => { throw new Error('supervisor stopped'); })]);
    assert.equal(bytes.toString(),'ok\n');
  }
  child.stdout.on('data',() => { output = true; });
  child.stderr.on('data',() => { output = true; });
  child.on('message',async message => {
    try {
      if (message.failure) throw new Error('isolated '+role+' failed at '+message.failure);
      if (message.result) {
        assert.equal(result,undefined);
        result = message.result;
        return;
      }
      const {method,args,id} = message;
      assert.ok(Object.hasOwn(handlers,method));
      const reply = await handlers[method](...args,authorize);
      child.send({id,reply});
    } catch (error) { stop(error); }
  });
  child.stdio[4].end(JSON.stringify(data.selection));
  child.send(data);
  const status = await exit;
  if (failure) throw failure;
  assert.deepEqual(status,[0,null]);
  assert.equal(output,false);
  assert.equal(result.supervisor,child.pid);
  assert.notEqual(result.pid,child.pid);
  return result;
}

test('closed restart with Python FD6 verifies the committed WAL login over HTTP and FD7 and stops on scope loss',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,revision,calls} = await setup(t,{revision:true,restart});
    const {path} = pair.active;
    const release = await holdReader(t,path);
    const before = readFileSync(path);
    const {common,login,handlers,writes,confirmed} = wire(pair,session,password,dispatch,restart);
    const writer = await run('writer',{...common,login},handlers);
    assert.equal(writer.ok,true);
    assert.deepEqual(writes,['reserve','observe','confirm','observe']);
    assert.deepEqual(calls.splice(0).map(c => c.method),['observeHead','observeFinalization']);
    assert.ok(statSync(path+'-wal').size > 0 && before.equals(readFileSync(path)));

    // No live JS client, session, handle or verified handover can cross here.
    // The writer has exited and the application only receives the request.
    const observations = [];
    const reader = await run('coordinator',{
      ...common,
      request:inspectRequest(writer.cookie,revision),
    },{
      witness(request) {
        observations.push(request.kind);
        return restart.witness(request);
      },
      read:restart.read,
    });
    assert.equal(new Set([process.pid,writer.supervisor,writer.pid,reader.supervisor,reader.pid,reader.application]).size,6);
    assert.equal(new Set([fstatSync(6).ino,writer.scope,reader.scope]).size,3);
    assert.ok(observations.includes('main') && observations.includes('dlq'));
    assert.equal(reader.response.status,200);
    assertRevisionInspection(reader.response.result,revision);
    assert.equal(reader.revoked,true);
    // Startup, unrecognized cookie and valid inspection each audit the head.
    assert.deepEqual(calls.map(call => call.method),Array(3).fill(['observeHead','observeFinalization']).flat());
    for (const {request} of calls) assert.deepEqual({...request.payload},{
      expectedVersion:'44',previousPosition:'1',previousCommitment:confirmed(),
    });
    assert.ok(before.equals(readFileSync(path)));
    await release();
  });

function wire(pair,session,password,dispatch,restart,drop) {
  const {path} = pair.active;
  const snapshot = ({path,integrityKey,anchorBytes}) => ({path,integrityKey,anchorBytes});
  const common = {selection:pair.selection,path,target:snapshot(pair.target),
    source:snapshot(pair.source),credentials:restart.credentials,
    link:pair.provenance.link.path,seal:pair.provenance.seal.path,
    authFingerprintKey:pair.authFingerprintKey,finalizationBytes:pair.finalizationBytes};
  const writes = [];
  const login = {operation:'auth.login',operationId:randomUUID(),session:'',
    payload:{email:JSON.parse(pair.target.anchorBytes).ownerEmail,password}};
  let commitment;
  const handlers = {
    witness:restart.witness,
    async read(method,body,authorize) {
      if (['observeHead','observeFinalization'].includes(method)) return restart.read(method,body);
      const request = captureOperationalV2AuthorityRequest(method,JSON.parse(body));
      writes.push(method);
      const proof = {};
      if (method === 'reserve') {
        const {version,position,commitment} = JSON.parse(pair.target.anchorBytes).genesis;
        proof.predecessor = {version,position,commitment};
        proof.authority = restart.authority;
      }
      if (method === 'confirm') {
        // Independent connection, distinct process from the writer. Verify
        // the cursor and journal link before allowing remote confirmation.
        const db = new DatabaseSync(common.path,{readOnly:true});
        const archive = new DatabaseSync('file:/proc/self/fd/'+pair.target.fd+'?mode=ro&immutable=1',{readOnly:true});
        try {
          db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON');
          archive.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON');
          const {mainDev,mainIno} = pair.selection.archive;
          const {anchorBytes,integrityKey} = pair.target;
          const audited = await inspectOwnerRevisionHead({db:archive,anchorBytes,integrityKey,mainDev,mainIno},
            db,session,pair.selection,pair.authFingerprintKey,() => { session.check(); return true; });
          assert.equal(audited.journalVerified,true);
          assert.equal(audited.snapshotVerified,true);
          assert.equal(audited.last.operation_id,request.payload.operationId);
          proof.successor = db.prepare(`SELECT h.version,h.position,h.commitment FROM posta_freshness_head h
            JOIN posta_freshness_log l USING(version,position,commitment,snapshot)
            WHERE h.singleton=1 AND l.operation_type='auth-session' AND l.operation_id=?`).get(request.payload.operationId);
          for (const field of ['position','version','commitment']) assert.equal(proof.successor[field],audited[field]);
          assert.equal(proof.successor.version,'44');
          assert.equal(proof.successor.position,'1');
          commitment = proof.successor.commitment;
          assert.equal(commitment,request.payload.nextCommitment);
        } finally { archive.close(); db.close(); }
      }
      await authorize({method,body,...proof});
      const outcome = await dispatch(method,request.payload);
      const reply = buildOperationalV2AuthorityResponse(method,request,body,outcome);
      await authorize({reply});
      if (drop === method) return Buffer.from('{}');
      return Buffer.from(JSON.stringify(reply));
    },
  };
  return {common,login,handlers,writes,confirmed:() => commitment};
}

test('lost login confirmation closes FD6 and a new verified writer recovers the same login without another reservation',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,calls} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,confirmed} = wire(pair,session,password,dispatch,restart,'confirm');
    // No external reader. The writer must protect the WAL during its own close.
    const before = readFileSync(common.path);
    const refused = await run('writer',{...common,login,refuse:true},handlers);
    assert.equal(refused.refused,true);
    assert.equal(refused.cookie,undefined);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    assert.ok(before.equals(readFileSync(common.path)));
    assert.ok(statSync(common.path+'-wal').size > 0);
    const again = await run('writer',{...common,login},handlers);
    assert.equal(again.ok,true);
    assert.match(again.cookie.token,/^[0-9a-f]{64}$/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    assert.deepEqual(calls.map(c => c.method),['observeHead','observeFinalization','observeHead','observeFinalization']);
    assert.deepEqual({...calls.at(-1).request.payload},{
      expectedVersion:'44',previousPosition:'1',previousCommitment:confirmed(),
    });
    assert.ok(before.equals(readFileSync(common.path)));
  });

test('invalid password aborts the writer before reservation and leaves the sealed head intact',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,dispatch,calls} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes} = wire(pair,session,randomUUID(),dispatch,restart);
    const before = readFileSync(common.path);
    const refused = await run('writer',{...common,login,refuse:true},handlers);
    assert.equal(refused.refused,true);
    assert.equal(refused.cookie,undefined);
    assert.deepEqual(writes,[]);
    assert.deepEqual(calls.map(c => c.method),['observeHead','observeFinalization']);
    assert.ok(before.equals(readFileSync(common.path)));
  });

test('unobserved reservation stops before local login and a fresh client refuses the pending authority',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,calls} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes} = wire(pair,session,password,dispatch,restart,'reserve');
    const before = readFileSync(common.path);
    for (let i=0; i<2; i++) {
      const result = await run('writer',{...common,login,refuse:true},handlers);
      assert.equal(result.refused,true);
      assert.equal(result.cookie,undefined);
      assert.deepEqual(writes,['reserve']);
      assert.ok(before.equals(readFileSync(common.path)));
      const db = new DatabaseSync(common.path,{readOnly:true});
      try {
        for (const table of ['sessions','login_operations','posta_freshness_log']) {
          assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
        }
      } finally { db.close(); }
    }
    assert.deepEqual(calls.map(c => c.method),['observeHead','observeFinalization','observeHead']);
  });
