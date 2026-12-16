// Linux socketpairs only. The synthetic authority can be rebuilt from its persisted rows.
// Credentials and the synthetic login cookie travel on private IPC, never argv.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {dirname,join} from 'node:path';
import {serveOwnerRevision} from './helpers/owner-revision-authority-peer.mjs';
import {chmodSync,closeSync,copyFileSync,mkdtempSync,readdirSync,readSync,rmSync,writeSync,fstatSync,readFileSync,statSync,unlinkSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {parseStrictJson} from '../server/intake/strict-json.mjs';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {assertRevisionInspection,holdReader,inspectRequest,isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';

import {bindOwnerRevisionRequest,bindOwnerAuthRequest} from '../server/intake/owner-revision-operation.mjs';
import {inspectOwnerRevisionHead} from '../server/intake/owner-revision-catalogue.mjs';
import {captureOperationalV2AuthorityRequest,buildOperationalV2AuthorityResponse} from '../server/intake/operational-v2-authority-protocol.mjs';

const runtimeChild = fileURLToPath(new URL('./helpers/owner-revision-runtime-child.mjs',import.meta.url));
const worker = fileURLToPath(new URL('./helpers/owner-revision-restart.mjs',import.meta.url));
const launcher = fileURLToPath(new URL('./helpers/owner-revision-restart.py',import.meta.url));

// A peer for the coordinator's real FD23/24 loaders. Only synthetic
// authority rows and signed observations are served in this lab.
const withholdReply = Symbol('stalled FD23 read');
function serve(socket,maximum,handle,stop) {
  let pending = Buffer.alloc(0),busy = false;
  socket.on('error',stop);
  socket.on('data',async chunk => {
    try {
      if (busy || pending.length + chunk.length > maximum) throw new Error('invalid peer frame');
      pending = Buffer.concat([pending,chunk]);
      const end = pending.indexOf(10);
      if (end < 0) return;
      if (end !== pending.length-1) throw new Error('overlapping peer frames');
      const frame = parseStrictJson(pending.subarray(0,end),{maxBytes:maximum,maxDepth:6});
      pending.fill(0);
      pending = Buffer.alloc(0);
      busy = true;
      const reply = await handle(frame);
      if (reply === withholdReply) return;
      if (!Buffer.isBuffer(reply) || reply.includes(10) || reply.length+1 > maximum) throw new Error('invalid peer reply');
      busy = false;
      socket.write(Buffer.concat([reply,Buffer.from('\n')]));
    } catch (error) { stop(error); }
  });
}

async function run(role, data, handlers) {
  const selection = role === 'writer' && data.http ? [data.selection,handlers.limitFile()] : data.selection;
  const packaged = !!data.packaged;
  const direct = packaged || role === 'coordinator' || (role === 'writer' && data.http);
  const scenario = packaged ? 'packaged-'+role : direct && role === 'writer' ? 'http-writer' : role;
  const child = spawn('python3',['-I','-B',launcher,process.execPath,'--no-warnings',packaged ? runtimeChild : worker,scenario],{
    env:{PATH:process.env.PATH,NODE_ENV:'test',POSTA_TEST_SLICE:'1',INVOCATION_ID:randomBytes(16).toString('hex')},
    stdio:['ignore','pipe','pipe','ipc','pipe','pipe',...(direct ? ['pipe','pipe'] : [])],serialization:'advanced',detached:true,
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
    if (bytes.toString() === 'terminal-refused\n') throw new Error('supervisor rejected pending authority');
    if (bytes.toString() === 'ledger-refused\n') throw new Error('ledger refused before dispatch');
    assert.equal(bytes.toString(),'ok\n');
  }
  const witnessKinds = new Set();
  let queries = 0;
  if (direct) {
    serve(child.stdio[6],16384,frame => {
      if (frame.protocol !== 'POSTA_AUTHORITY_V2_DISPATCH_FRAME_V1' ||
          Object.keys(frame).length !== 3 || typeof frame.body !== 'string') throw new Error('invalid dispatch');
      queries++;
      if (packaged && role === 'revoke-read') {
        assert.equal(queries,1);
        assert.equal(frame.method,'observeHead');
        // Never answer this RPC. Ask the Python peer to disconnect FD6.
        const deadline = setTimeout(() => stop(new Error('revocation stalled')),5000);
        child.once('close',() => clearTimeout(deadline));
        gate.write('revoke\n');
        return withholdReply;
      }
      if (packaged && role === 'revision' && ['reserve','observe','confirm'].includes(frame.method)) {
        return serveOwnerRevision(frame.method,frame.body,handlers,authorize);
      }
      return handlers.read(frame.method,frame.body,authorize);
    },stop);
    serve(child.stdio[7],32768,frame => {
      witnessKinds.add(frame.kind);
      return handlers.witness(frame);
    },stop);
  }
  child.stdout.on('data',() => { output = true; });
  // Surface only Python source locations if the supervisor fails. Do not
  // include traceback text or protocol bytes in test diagnostics.
  const trace = [];
  child.stderr.on('data',chunk => {
    output = true;
    for (const hit of chunk.toString().matchAll(/(?:^|\/)([a-zA-Z0-9_-]+\.py)", line ([0-9]+)/gm)) {
      if (trace.length < 10) trace.push(hit[1]+':'+hit[2]);
    }
  });
  child.on('message',async message => {
    try {
      if (message.failure) throw new Error('isolated '+role+' failed at '+message.failure);
      if (message.result) {
        assert.equal(result,undefined);
        result = message.result;
        return;
      }
      if (direct) throw new Error('unexpected authority request over IPC');
      const {method,args,id} = message;
      assert.ok(Object.hasOwn(handlers,method));
      const reply = await handlers[method](...args,authorize);
      child.send({id,reply});
    } catch (error) { stop(error); }
  });
  child.stdio[4].end(JSON.stringify(packaged ?
    [selection,createHash('sha256').update(readFileSync(data.packaged)).digest('hex')] :
    ['recovery','terminal','revision-repair','revision-terminal'].includes(role) ? [data.selection,data.recovery] : selection));
  child.send(data);
  const status = await exit;
  if (failure) throw failure;
  assert.deepEqual(status,[0,null],role+' supervisor '+trace.join(' '));
  assert.equal(output,false);
  if (direct) {
    if (role === 'revoke-read') assert.equal(queries,1);
    else assert.ok(queries >= 2);
    assert.deepEqual(witnessKinds,new Set(['main','dlq']));
  }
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
  const storage = {journal:restart.recordsPath+'.ledger',labKey:randomBytes(32).toString('hex')};
  const anchor = JSON.parse(pair.target.anchorBytes);
  const {operationUuid,operationId,requestDigest} = bindOwnerAuthRequest(pair.selection,anchor,
    {...login,payload:{email:anchor.ownerEmail}});
  const recovery = {operationUuid,operationId,requestDigest,operationKind:'reconcile-committed'};
  async function auditCommit(cancelling = false) {
    const proof = {authority:restart.authority,...storage};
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
        db,session,pair.selection,pair.authFingerprintKey,() => { session.check(); return true; },true);
      assert.equal(audited.journalVerified,true);
      assert.equal(audited.snapshotVerified,true);
      if (cancelling && !audited.last) {
        const {version,position,commitment,snapshot} = anchor.genesis;
        assert.deepEqual([audited.version,audited.position,audited.commitment,audited.snapshot],
          [version,position,commitment,snapshot]);
        proof.predecessor = {version,position,commitment};
        return proof;
      }
      if (cancelling) assert.equal(audited.snapshot,anchor.genesis.snapshot);
      assert.equal(audited.last.operation_id,operationId);
      proof.successor = db.prepare(`SELECT h.version,h.position,h.commitment FROM posta_freshness_head h
        JOIN posta_freshness_log l USING(version,position,commitment,snapshot)
        WHERE h.singleton=1 AND l.operation_type=? AND l.operation_id=?`).get(cancelling ? 'cancel-auth-session' : 'auth-session',operationId);
      for (const field of ['position','version','commitment']) assert.equal(proof.successor[field],audited[field]);
      assert.equal(proof.successor.version,'44');
      assert.equal(proof.successor.position,'1');
      proof.predecessor = {version:String(BigInt(audited.version)-2n),position:String(BigInt(audited.position)-1n),
        commitment:audited.last.prior_commitment};
      return proof;
    } finally { archive.close(); db.close(); }
  }
  const revisionCalls = [];
  function revisionHandlers(request,repairMode) {
    const {archive} = pair.selection;
    const binding = bindOwnerRevisionRequest(pair.selection,{
      installationId:archive.installationId,storeId:archive.storeId,tenant:archive.tenantId,actor:archive.actor,
      campaign:request.payload.campaign,operationId:request.operationId,payload:request.payload.request,
    });
    let pending;
    return {
      backend:restart.backend,
      witness:value => restart.witness(value),
      observer:(url,body) => restart.observer(url,body),
      async read(method,body,authorize) {
        assert.ok(['observeHead','observeFinalization'].includes(method));
        if (!repairMode) return restart.read(method,body);
        await authorize({method,body});
        revisionCalls.push(method);
        const bytes = await restart.read(method,body);
        await authorize({reply:JSON.parse(bytes)});
        return bytes;
      },
      async authorizeRevision(method,body,authorize) {
        assert.equal(pending,undefined);
        const {payload} = JSON.parse(body);
        if (method === 'discoverPrepared') assert.deepEqual(payload,{});
        else {
          assert.equal(payload.operationId,binding.operationId);
          assert.equal(payload.operationType,'campaign-revision');
        }
        const startRecovery = method === 'discoverPrepared' || (repairMode === 'terminal' && method === 'observe');
        const proof = {};
        if (method === 'reserve' || method === 'confirm' || startRecovery) {
          const db = new DatabaseSync(common.path,{readOnly:true});
          const sealed = new DatabaseSync('file:/proc/self/fd/'+pair.target.fd+'?mode=ro&immutable=1',{readOnly:true});
          try {
            db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON');
            sealed.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA foreign_keys=ON');
            const {anchorBytes,integrityKey} = pair.target;
            const {mainDev,mainIno} = archive;
            const head = await inspectOwnerRevisionHead({db:sealed,anchorBytes,integrityKey,mainDev,mainIno},
              db,session,pair.selection,pair.authFingerprintKey,() => { session.check(); return true; },true);
            assert.ok(head.snapshotVerified && head.journalVerified);
            const {position,version,commitment} = head;
            if (method === 'reserve') {
              Object.assign(proof,storage,{authority:restart.authority,predecessor:{position,version,commitment}});
            } else {
              assert.equal(head.last.operation_id,binding.operationId);
              assert.equal(head.last.operation_type,'campaign-revision');
              const receipt = db.prepare('SELECT * FROM campaign_revision_receipts WHERE authority_id=?').get(binding.operationId);
              assert.equal(receipt.action,binding.action);
              assert.equal(receipt.request_digest,binding.requestDigest);
              assert.equal(receipt.operation_id,binding.operationUuid);
              proof.successor = {position,version,commitment};
              if (startRecovery) Object.assign(proof,storage,{authority:restart.authority,predecessor:{
                version:String(BigInt(version)-2n),position:String(BigInt(position)-1n),commitment:head.last.prior_commitment,
              }});
            }
          } finally { sealed.close(); db.close(); }
        }
        await authorize({method,body,...proof});
        revisionCalls.push(method);
        pending = method;
        return true;
      },
      dynamo(name,input) {
        assert.ok(pending);
        if (name === 'TransactWriteItemsCommand') assert.ok(['reserve','confirm'].includes(pending));
        return restart.dynamo(name,input);
      },
      async finishRevision(reply,authorize) {
        assert.ok(pending);
        await authorize({reply});
        pending = undefined;
        return true;
      },
    };
  }
  let limitFile;
  const handlers = {
    limitFile() {
      if (!limitFile) {
        const path = join(dirname(restart.credentials.directory),'login-limit.sqlite');
        execFileSync('python3',['-B','-c',
          'import sys; from scripts.posta_owner_login_limiter import provision; provision(sys.argv[1])',path]);
        limitFile = path;
      }
      return limitFile;
    },
    witness:request => restart.witness(request),
    async read(method,body,authorize) {
      if (['observeHead','observeFinalization'].includes(method)) return restart.read(method,body);
      const request = captureOperationalV2AuthorityRequest(method,JSON.parse(body));
      writes.push(method);
      const proof = {};
      if (method === 'reserve') {
        const {version,position,commitment} = JSON.parse(pair.target.anchorBytes).genesis;
        proof.predecessor = {version,position,commitment};
        proof.authority = restart.authority;
        assert.equal(request.payload.operationId,operationId);
        Object.assign(proof,storage);
      }
      if (method === 'confirm') {
        assert.equal(request.payload.operationId,operationId);
        proof.successor = (await auditCommit()).successor;
        commitment = proof.successor.commitment;
        assert.equal(commitment,request.payload.nextCommitment);
        if (drop === 'before-confirm') throw new Error('kill before remote confirmation');
      }
      await authorize({method,body,...proof});
      const outcome = await dispatch(method,request.payload);
      if (method === 'confirm' && drop === 'terminal-confirm') throw new Error('kill after remote confirm');
      const reply = buildOperationalV2AuthorityResponse(method,request,body,outcome);
      await authorize({reply});
      if (drop === method || (method === 'reserve' && ['cancel-before-finalize','cancel-before-local','terminal-cancel'].includes(drop))) return Buffer.from('{}');
      return Buffer.from(JSON.stringify(reply));
    },
  };
  const repairs = [],forwarded = [];
  const cancelIntent = {...recovery,operationKind:'reconcile-uncommitted'};
  const recoveryChannel = (cancelling,terminal = false) => ({
    witness:request => restart.witness(request),
    async read(method,body,authorize) {
      repairs.push(method);
      const request = captureOperationalV2AuthorityRequest(method,JSON.parse(body));
      if (terminal) assert.ok(['observe','observeHead','observeFinalization'].includes(method));
      const proof = method === (terminal ? 'observe' : 'discoverPrepared') ? await auditCommit(cancelling) : {};
      if (method === 'finalizeCancellation') {
        proof.successor = (await auditCommit(true)).successor;
        assert.equal(request.payload.nextCommitment,proof.successor.commitment);
        if (drop === 'cancel-before-finalize' && !forwarded.includes('finalizeCancellation') &&
            repairs.filter(m => m === 'finalizeCancellation').length === 1) {
          throw new Error('kill after local cancellation');
        }
      }
      await authorize({method,body,...proof});
      forwarded.push(method);
      if (['observeHead','observeFinalization'].includes(method)) {
        const bytes = await restart.read(method,body);
        await authorize({reply:JSON.parse(bytes)});
        return bytes;
      }
      const result = await (cancelling ? restart.cancel : restart.recover)(method,request.payload);
      if (drop === 'terminal-cancel' && method === 'finalizeCancellation') {
        throw new Error('kill after remote cancellation');
      }
      const reply = buildOperationalV2AuthorityResponse(method,request,body,result);
      await authorize({reply});
      if (drop === 'cancel-before-local' && method === 'observe' && forwarded.length === 4) {
        throw new Error('kill before local cancellation');
      }
      return Buffer.from(JSON.stringify(reply));
    },
  });
  return {common,login,handlers,writes,revisionHandlers,revisionCalls,confirmed:() => commitment,recovery,repair:recoveryChannel(false),
    terminal:recoveryChannel(false,true),cancelTerminal:recoveryChannel(true,true),
    cancel:recoveryChannel(true),cancelIntent,repairs,forwarded,journal:storage.journal};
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
    const {common,login,handlers,writes,recovery,repair,repairs} = wire(pair,session,password,dispatch,restart,'reserve');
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
    await restart.reboot();
    const denied = await run('recovery',{...common,recovery,refuse:true},repair);
    assert.equal(denied.refused,true);
    assert.deepEqual(repairs,[]);
  });

test('a committed login is reconciled after writer death and authority adapter restart without issuing a second login',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch,client} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,confirmed,recovery,repair,repairs} =
      wire(pair,session,password,dispatch,restart,'before-confirm');
    await assert.rejects(run('writer',{...common,login},handlers),/kill before remote confirmation/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    // The failed writer requested confirm, but the harness killed its process
    // group before the RPC could be forwarded. Only the PREPARED row survived.
    const before = [common.path,common.path+'-wal'].map(path => readFileSync(path));
    const next = await restart.reboot();
    assert.equal(client.status().closed,true);
    assert.notEqual(next,client);
    const result = await run('recovery',{...common,recovery},repair);
    assert.deepEqual(result.report,{reconciled:true,operationId:recovery.operationId,ack:false,send:false,admission:false});
    assert.deepEqual(repairs,['discoverPrepared','observe','observeFinalizationPrepared','confirm','observe',
      'observeHead','observeFinalization']);
    assert.ok(before[0].equals(readFileSync(common.path)) && before[1].equals(readFileSync(common.path+'-wal')));
    // The repaired result must survive another loss of all authority adapters.
    await restart.reboot();
    const repeated = await run('writer',{...common,login},handlers);
    assert.equal(repeated.ok,true);
    assert.match(repeated.cookie.token,/^[a-f0-9]{64}$/);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM login_operations').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions').get().n,1);
      assert.equal(db.prepare('SELECT token FROM sessions').get().token,repeated.cookie.token);
      assert.equal(db.prepare('SELECT commitment FROM posta_freshness_head').get().commitment,confirmed());
    } finally { db.close(); }
  });

test('recovery refuses a substituted login fingerprint and a missing dispatcher ledger before any remote call',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,recovery,repair,repairs,forwarded,journal,cancel,cancelIntent} =
      wire(pair,session,password,dispatch,restart,'before-confirm');
    await assert.rejects(run('writer',{...common,login},handlers),/kill before remote confirmation/);
    await restart.reboot();
    const original = readFileSync(restart.recordsPath);
    const cancelled = await run('recovery',{...common,recovery:cancelIntent,refuse:true},cancel);
    assert.equal(cancelled.refused,true);
    assert.deepEqual(repairs,[]);
    const fake = {...recovery,requestDigest:'0'.repeat(64)};
    const refused = await run('recovery',{...common,recovery:fake,refuse:true},repair);
    assert.equal(refused.refused,true);
    assert.deepEqual(repairs,[]);
    unlinkSync(journal);
    await assert.rejects(run('recovery',{...common,recovery},repair),/ledger refused before dispatch/);
    assert.deepEqual(repairs,['discoverPrepared']);
    assert.deepEqual(forwarded,[]);
    assert.ok(original.equals(readFileSync(restart.recordsPath)));
  });

for (const [drop,scenario] of [
  ['reserve',''],
  ['cancel-before-local',' after death before the local marker'],
  ['cancel-before-finalize',' after death with the local marker'],
]) {
  test('cancel pending login without creating a session'+scenario,
    {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
      if (isolateOwnerRevision(t,import.meta.url)) return;
      const restart = {};
      const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
      const {common,login,handlers,writes,cancelIntent:recovery,cancel,forwarded} =
        wire(pair,session,password,dispatch,restart,drop);
      const refused = await run('writer',{...common,login,refuse:true},handlers);
      assert.equal(refused.refused,true);
      assert.deepEqual(writes,['reserve']);
      await restart.reboot();
      const initial = ['discoverPrepared','observe','claimCancellation','observe'];
      if (drop !== 'reserve') {
        const before = drop === 'cancel-before-local';
        await assert.rejects(run('recovery',{...common,recovery},cancel),
          before ? /kill before local cancellation/ : /kill after local cancellation/);
        const db = new DatabaseSync(common.path,{readOnly:true});
        try {
          assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,before ? 0 : 1);
        } finally { db.close(); }
        assert.deepEqual(forwarded,initial);
        await restart.reboot();
        initial.push('discoverPrepared','observe');
      }
      const result = await run('recovery',{...common,recovery},cancel);
      assert.deepEqual(result.report,{reconciled:true,cancelled:true,operationId:recovery.operationId,
        admission:false,send:false,ack:false});
      assert.deepEqual(forwarded,[...initial,'finalizeCancellation','observe','observeHead','observeFinalization']);
      await restart.reboot();
      // Replaying this UUID must never establish a new session.
      const replay = await run('writer',{...common,login,refuse:true},handlers);
      assert.equal(replay.refused,true);
      assert.deepEqual(writes,['reserve']);
      const db = new DatabaseSync(common.path,{readOnly:true});
      try {
        for (const table of ['sessions','login_operations','logout_operations']) {
          assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
        }
        const rows = db.prepare('SELECT * FROM posta_freshness_log').all();
        assert.equal(rows.length,1);
        const row = rows[0];
        assert.equal(row.operation_type,'cancel-auth-session');
        assert.equal(row.operation_id,recovery.operationId);
        assert.equal(row.position,'1');
        assert.equal(row.version,'44');
        assert.equal(row.snapshot,JSON.parse(pair.target.anchorBytes).genesis.snapshot);
      } finally { db.close(); }
    });
}

for (const cancelling of [false,true]) {
  const name = cancelling ? 'cancel' : 'confirm';
  test('terminal login observation after process death at '+name+' never repeats a mutation',
    {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
      if (isolateOwnerRevision(t,import.meta.url)) return;
      const restart = {};
      const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
      const fixture = wire(pair,session,password,dispatch,restart,'terminal-'+name);
      const {common,login,handlers,writes,forwarded,cancel,cancelIntent,repairs} = fixture;
      const recovery = cancelling ? cancelIntent : fixture.recovery;
      const terminal = cancelling ? fixture.cancelTerminal : fixture.terminal;
      if (cancelling) {
        const refused = await run('writer',{...common,login,refuse:true},handlers);
        assert.equal(refused.refused,true);
        await restart.reboot();
        await assert.rejects(run('recovery',{...common,recovery},cancel),/kill after remote cancellation/);
        assert.deepEqual(forwarded,['discoverPrepared','observe','claimCancellation','observe','finalizeCancellation']);
      } else {
        await assert.rejects(run('writer',{...common,login},handlers),/kill after remote confirm/);
      }
      const prior = [...forwarded];
      const paths = [common.path,common.path+'-wal',restart.recordsPath];
      const before = paths.map(path => readFileSync(path));
      await restart.reboot();
      // A grant for the opposite direction cannot relabel the local effect.
      const wrong = cancelling ? fixture.recovery : cancelIntent;
      const attempts = repairs.length;
      const denied = await run('terminal',{...common,recovery:wrong,refuse:true},terminal);
      assert.equal(denied.refused,true);
      assert.equal(repairs.length,attempts);
      const reads = ['observe','observeHead','observeFinalization'];
      for (let i=0; i<2; i++) {
        await restart.reboot();
        const result = await run('terminal',{...common,recovery},terminal);
        assert.deepEqual(result.report,{reconciled:true,operationId:recovery.operationId,
          ...(cancelling ? {cancelled:true} : {}),admission:false,send:false,ack:false});
        prior.push(...reads);
        assert.deepEqual(forwarded,prior);
        assert.deepEqual(writes,cancelling ? ['reserve'] : ['reserve','observe','confirm']);
        for (const [j,path] of paths.entries()) assert.ok(before[j].equals(readFileSync(path)));
      }
    });
}

test('terminal login observation refuses a local commit without dispatch of confirm',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,recovery,terminal,forwarded} =
      wire(pair,session,password,dispatch,restart,'before-confirm');
    await assert.rejects(run('writer',{...common,login},handlers),/kill before remote confirmation/);
    await restart.reboot();
    await assert.rejects(run('terminal',{...common,recovery},terminal),/ledger refused before dispatch/);
    assert.deepEqual(forwarded,[]);
  });

test('pinned review and approval share one verified journal across supervisor restarts',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    await approvalFlow(t,false);
  });

test('packaged owner runtime authenticates, inspects and approves once across restarts',
  {skip:process.argv[3] !== '--packaged-owner' || process.platform !== 'linux' || process.getuid() !== 1001},
  async t => {
    assert.equal(process.argv[2],'--local-fd6');
    await approvalFlow(t,true);
  });

function preparePackage(t,{directory,pin}) {
  const workspace = mkdtempSync('/fixture/owner-');
  t.after(() => rmSync(workspace,{recursive:true,force:true}));
  execFileSync('python3',['-I','-B','tests/helpers/package-owner-runtime.py',workspace]);
  const dest = '/run/credentials/posta-intake-coordinator.service';
  assert.deepEqual(readdirSync(dest),[]);
  for (const name of readdirSync(directory)) copyFileSync(join(directory,name),join(dest,name));
  chmodSync(dest,0o500);
  const reply = Buffer.alloc(3);
  assert.equal(writeSync(9,readFileSync(pin)),65);
  assert.equal(readSync(9,reply,0,3,null),3);
  assert.equal(reply.toString(),'ok\n');
  closeSync(9);
  return join(workspace,'bundle.mjs');
}

async function approvalFlow(t,packaged) {
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    if (packaged) {
      common.packaged = preparePackage(t,common.credentials);
      delete common.credentials;
    }
    const {http:logged} = await run('writer',{...common,login,http:true},handlers);
    assert.equal(logged.status,200);
    assert.deepEqual(writes,['reserve','observe','confirm','observe']);
    const make = payload => ({operation:'campaign.revision.write',operationId:randomUUID(),
      session:logged.cookie.token,payload:{campaign:pair.selection.archive.campaign,request:payload}});
    async function write(request) {
      await restart.reboot();
      const response = await run('revision',{...common,request,http:true,...(packaged ? {} : {backend:restart.backend})},revisionHandlers(request));
      return response.http;
    }
    const review = make({action:'review',purpose:'Cursos',windowStart:new Date(Date.now()-30000).toISOString(),
      windowEnd:new Date(Date.now()+1800000).toISOString()});
    const created = await write(review);
    assert.equal(created.status,201);
    await restart.reboot();
    if (packaged) {
      const closed = await run('revoke-read',common,{witness:restart.witness});
      assert.equal(closed.revoked,true);
      await restart.reboot();
    }
    const inspected = await run('coordinator',{
      ...common,request:inspectRequest(logged.cookie,created.body),
    },{witness:restart.witness,read:restart.read});
    assert.equal(inspected.response.status,200);
    assertRevisionInspection(inspected.response.result,created.body);
    const approve = make({action:'approve',revision:created.body.id});
    const approved = await write(approve);
    assert.equal(approved.status,200);
    assert.equal(approved.body.revision,created.body.id);
    assert.deepEqual(await write(approve),approved);
    const conflict = make({action:'approve',revision:'other:1'});
    conflict.operationId = approve.operationId;
    assert.equal((await write(conflict)).status,409);
    const flow = ['reserve','observe','confirm','observe'];
    assert.deepEqual(revisionCalls,[...flow,...flow]);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,2);
      assert.deepEqual(db.prepare('SELECT operation_type FROM posta_freshness_log ORDER BY position').all()
        .map(r => r.operation_type),['auth-session','campaign-revision','campaign-revision']);
    } finally { db.close(); }
}

test('pinned review rolls back when the trusted clock expires after the journal update',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    await restart.reboot();
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'review',purpose:'Cursos',
        windowStart:new Date(Date.now()-60000).toISOString(),windowEnd:new Date(Date.now()+35000).toISOString()}}};
    const response = await run('revision',{...common,request,backend:restart.backend,expireAtCommit:true},
      revisionHandlers(request));
    assert.equal(response.refused,true);
    assert.deepEqual(revisionCalls,['reserve','observe']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,0);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM posta_freshness_log').get().n,1);
      assert.equal(db.prepare('SELECT version FROM posta_freshness_head').get().version,'44');
    } finally { db.close(); }
  });

test('a committed review without dispatch of confirm cannot be replayed as success after restart',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'review',purpose:'Cursos',
        windowStart:new Date(Date.now()-60000).toISOString(),windowEnd:new Date(Date.now()+1800000).toISOString()}}};
    await restart.reboot();
    const normal = revisionHandlers(request);
    await assert.rejects(run('revision',{...common,request,backend:restart.backend},{
      ...normal,
      authorizeRevision(method,...args) {
        if (method === 'confirm') throw new Error('writer interrupted before confirmation dispatch');
        return normal.authorizeRevision(method,...args);
      },
    }),/writer interrupted before confirmation dispatch/);
    function committed() {
      const db = new DatabaseSync(common.path,{readOnly:true});
      try {
        assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,1);
        return db.prepare('SELECT operation_type,operation_id FROM posta_freshness_log ORDER BY position').all();
      } finally { db.close(); }
    }
    const journal = committed();
    assert.deepEqual(journal.map(e => e.operation_type),['auth-session','campaign-revision']);
    await restart.reboot();
    const denied = await run('revision',{...common,request,backend:restart.backend,refuse:true},revisionHandlers(request));
    assert.equal(denied.refused,true);
    assert.deepEqual(revisionCalls,['reserve','observe']);
    assert.deepEqual(committed(),journal);
    const recovery = revisionRecovery(pair,request);
    const repair = () => revisionHandlers(request,'repair');
    const fake = {...recovery,requestDigest:'0'.repeat(64)};
    const rejected = await run('revision-repair',{...common,backend:restart.backend,recovery:fake,refuse:true},repair());
    assert.equal(rejected.refused,true);
    assert.deepEqual(revisionCalls,['reserve','observe']);
    await restart.reboot();
    const repaired = await run('revision-repair',{...common,backend:restart.backend,recovery},repair());
    assert.deepEqual(repaired.report,{reconciled:true,operationId:recovery.operationId,ack:false,admission:false,send:false});
    assert.deepEqual(revisionCalls,['reserve','observe','discoverPrepared','observe','observeFinalizationPrepared',
      'confirm','observe','observeHead','observeFinalization']);
    assert.deepEqual(committed(),journal);
    // Re-open the application after the repair. First retrieve the original
    // receipt, then prove the ledger will allow a new, explicit approval.
    await restart.reboot();
    const replay = await run('revision',{...common,request,http:true,backend:restart.backend},revisionHandlers(request));
    assert.equal(replay.http.status,201);
    assert.equal(revisionCalls.length,9);
    assert.deepEqual(committed(),journal);
    const approval = {...request,operationId:randomUUID(),payload:{campaign:request.payload.campaign,
      request:{action:'approve',revision:replay.http.body.id}}};
    await restart.reboot();
    const next = await run('revision',{...common,request:approval,http:true,backend:restart.backend},revisionHandlers(approval));
    assert.equal(next.http.status,200);
    assert.equal(next.http.body.revision,replay.http.body.id);
    assert.deepEqual(revisionCalls.slice(9),['reserve','observe','confirm','observe']);
  });

function revisionRecovery(pair,request) {
  const {archive} = pair.selection;
  const {operationId,operationUuid,requestDigest} = bindOwnerRevisionRequest(pair.selection,{
    installationId:archive.installationId,storeId:archive.storeId,tenant:archive.tenantId,actor:archive.actor,
    campaign:request.payload.campaign,operationId:request.operationId,payload:request.payload.request,
  });
  return {operationUuid,operationId,requestDigest,operationKind:'reconcile-committed'};
}

test('terminal approval recovery observes the lost confirmation without another write',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch,revision} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'approve',revision:revision.id}}};
    await restart.reboot();
    const normal = revisionHandlers(request);
    await assert.rejects(run('revision',{...common,request,backend:restart.backend},{
      ...normal,
      finishRevision(reply,authorize) {
        if (revisionCalls.at(-1) === 'confirm') throw new Error('lost approval confirmation');
        return normal.finishRevision(reply,authorize);
      },
    }),/lost approval confirmation/);
    assert.deepEqual(revisionCalls,['reserve','observe','confirm']);
    const recovery = revisionRecovery(pair,request);
    await restart.reboot();
    const before = readFileSync(restart.recordsPath);
    const observed = await run('revision-terminal',{...common,backend:restart.backend,recovery},
      revisionHandlers(request,'terminal'));
    assert.deepEqual(observed.report,{reconciled:true,operationId:recovery.operationId,ack:false,admission:false,send:false});
    assert.deepEqual(revisionCalls,['reserve','observe','confirm','observe','observeHead','observeFinalization']);
    assert.ok(before.equals(readFileSync(restart.recordsPath)));
    await restart.reboot();
    const again = await run('revision',{...common,request,http:true,backend:restart.backend},revisionHandlers(request));
    assert.equal(again.http.status,200);
    assert.equal(again.http.body.revision,revision.id);
    assert.equal(revisionCalls.length,6);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_revision_receipts').get().n,1);
      assert.equal(db.prepare('SELECT COUNT(*) n FROM campaign_approvals').get().n,1);
    } finally { db.close(); }
  });

test('a durable approval confirmation attempt with remote PREPARED never permits a second confirmation',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch,revision} = await setup(t,{revision:true,restart});
    const {common,login,handlers,revisionHandlers,revisionCalls} = wire(pair,session,password,dispatch,restart);
    const logged = await run('writer',{...common,login},handlers);
    const request = {operation:'campaign.revision.write',operationId:randomUUID(),session:logged.cookie.token,
      payload:{campaign:pair.selection.archive.campaign,request:{action:'approve',revision:revision.id}}};
    await restart.reboot();
    const normal = revisionHandlers(request);
    await assert.rejects(run('revision',{...common,request,backend:restart.backend},{
      ...normal,
      async authorizeRevision(method,...args) {
        const allowed = await normal.authorizeRevision(method,...args);
        if (method === 'confirm') throw new Error('stopped before authority call');
        return allowed;
      },
    }),/stopped before authority call/);
    const recovery = revisionRecovery(pair,request);
    await restart.reboot();
    const before = readFileSync(restart.recordsPath);
    await assert.rejects(run('revision-repair',{...common,backend:restart.backend,recovery},
      revisionHandlers(request,'repair')),/ledger refused before dispatch/);
    assert.deepEqual(revisionCalls,['reserve','observe','confirm']);
    await restart.reboot();
    const terminal = revisionHandlers(request,'terminal');
    await assert.rejects(run('revision-terminal',{...common,backend:restart.backend,recovery},{
      ...terminal,
      finishRevision(reply,authorize) {
        assert.equal(reply.result.remoteState,'PREPARED');
        return terminal.finishRevision(reply,authorize);
      },
    }),/supervisor rejected pending authority/);
    assert.deepEqual(revisionCalls,['reserve','observe','confirm','observe']);
    assert.ok(before.equals(readFileSync(restart.recordsPath)));
  });

test('HTTP login issues no cookie before confirmation and recovers a single session on the original UUID',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url,120000)) return;
    const restart = {};
    const {pair,session,password,dispatch} = await setup(t,{revision:true,restart});
    const {common,login,handlers,writes} = wire(pair,session,password,dispatch,restart,'confirm');
    const attempt = async input => (await run('writer',{...common,login:input,http:true},handlers)).http;
    const wrong = {...login,payload:{...login.payload,password:randomUUID()}};
    const denied = async input => {
      const result = await attempt(input);
      assert.equal(result.status,503);
      assert.ok(!Object.hasOwn(result,'cookie'));
    };
    await denied(wrong);
    assert.deepEqual(writes,[]);
    await restart.reboot();
    await denied(login);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    await restart.reboot();
    // Possession of the UUID never substitutes for password verification.
    await denied(wrong);
    await restart.reboot();
    const recovered = await attempt(login);
    assert.equal(recovered.status,200);
    assert.ok(/^[a-f0-9]{64}$/.test(recovered.cookie.token));
    await restart.reboot();
    const replay = await attempt(login);
    assert.equal(replay.status,200);
    assert.ok(replay.cookie.token === recovered.cookie.token);
    assert.deepEqual(writes,['reserve','observe','confirm']);
    const db = new DatabaseSync(common.path,{readOnly:true});
    try {
      for (const table of ['login_operations','sessions','posta_freshness_log']) {
        assert.equal(db.prepare('SELECT COUNT(*) n FROM '+table).get().n,1);
      }
      const saved = db.prepare('SELECT session_token FROM login_operations WHERE operation_id=?').get(login.operationId);
      assert.ok(saved.session_token === recovered.cookie.token);
    } finally { db.close(); }
  });
