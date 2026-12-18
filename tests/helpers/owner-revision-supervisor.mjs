// Private Linux supervisor and synthetic authority shared by the V4 and V5 restart tests.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {serveOwnerRevision} from './owner-revision-authority-peer.mjs';
import {parseStrictJson} from '../../server/intake/strict-json.mjs';
import {bindOwnerRevisionRequest,bindOwnerAuthRequest,bindOwnerSessionRequest} from '../../server/intake/owner-revision-operation.mjs';
import {inspectOwnerRevisionHead} from '../../server/intake/owner-revision-catalogue.mjs';
import {captureOperationalV2AuthorityRequest,buildOperationalV2AuthorityResponse} from '../../server/intake/operational-v2-authority-protocol.mjs';

const runtimeChild = fileURLToPath(new URL('./owner-revision-runtime-child.mjs',import.meta.url));
const worker = fileURLToPath(new URL('./owner-revision-restart.mjs',import.meta.url));
const launcher = fileURLToPath(new URL('./owner-revision-restart.py',import.meta.url));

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

export async function run(role, data, handlers) {
  // The supervisor grants a V5 login only on its charged pair. A direct
  // V5 worker sends the FD9 charge itself, in place of the HTTP application.
  const charged = role === 'writer' && !!data.sessionKeys && !data.http;
  // The charged pair also receives the pinned anchor bytes: the launcher
  // derives the profile from them and never from the caller.
  // A packaged V5 login (data.v5) also pins the anchor for the charged pair.
  // Its keys never travel on IPC: the launcher reads them from credentials.
  const selection = role === 'writer' && (data.http || charged) ?
    [data.selection,handlers.limitFile(),...(charged || data.v5 ? [data.target.anchorBytes.toString('ascii')] : [])] : data.selection;
  const packaged = !!data.packaged;
  const direct = packaged || role === 'coordinator' || (role === 'writer' && data.http);
  const writer = charged ? 'charged-writer' : role;
  const scenario = data.past ? 'past-'+writer : data.expiring ? 'expiring-'+writer : handlers.logoutRecovery ? 'logout-'+role : packaged ? 'packaged-'+(data.v5 ? (data.v5.refuse ? 'v5-refused-' : data.v5.relogin ? 'v5-relogin-' : 'v5-') : '')+role : direct && role === 'writer' ? (data.uncharged ? 'uncharged-http-writer' : data.ordinary ? 'ordinary-http-writer' : 'http-writer') : writer;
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
  child.send(charged ? {...data,charged} : data);
  const status = await exit;
  if (failure) throw failure;
  assert.deepEqual(status,[0,null],role+' supervisor '+trace.join(' '));
  assert.equal(output,false);
  if (data.v5?.refuse) {
    // A refused V5 launch never reaches FD6, the authority or a witness.
    assert.equal(queries,0);
    assert.equal(witnessKinds.size,0);
  } else if (direct) {
    if (role === 'revoke-read') assert.equal(queries,1);
    // A login refused by the FD9 charge never reaches FD7 or the authority.
    else if (data.chargeRefused) assert.equal(queries,0);
    else assert.ok(queries >= 2);
    assert.deepEqual(witnessKinds,new Set(['main','dlq']));
  }
  assert.equal(result.supervisor,child.pid);
  assert.notEqual(result.pid,child.pid);
  return result;
}

export function wire(pair,session,password,dispatch,restart,drop,profile) {
  const {path} = pair.active;
  const snapshot = ({path,integrityKey,anchorBytes}) => ({path,integrityKey,anchorBytes});
  const common = {selection:pair.selection,path,target:snapshot(pair.target),
    source:snapshot(pair.source),credentials:restart.credentials,
    link:pair.provenance.link.path,seal:pair.provenance.seal.path,
    ...(profile ? {} : {authFingerprintKey:pair.authFingerprintKey}),finalizationBytes:pair.finalizationBytes};
  const writes = [];
  const login = {operation:'auth.login',operationId:randomUUID(),session:'',
    payload:{email:JSON.parse(pair.target.anchorBytes).ownerEmail,password}};
  let commitment;
  const storage = {journal:restart.recordsPath+'.ledger',labKey:randomBytes(32).toString('hex')};
  const anchor = JSON.parse(pair.target.anchorBytes);
  const normalized = {...login,payload:{email:anchor.ownerEmail}};
  const {operationUuid,operationId,requestDigest} = profile ? bindOwnerSessionRequest(profile,normalized) :
    bindOwnerAuthRequest(pair.selection,anchor,normalized);
  const auditHead = (file,db) => inspectOwnerRevisionHead(file,db,session,pair.selection,common.authFingerprintKey,
    () => { session.check(); return true; },true,profile);
  const recovery = {operationUuid,operationId,requestDigest,operationKind:'reconcile-committed'};
  async function auditCommit(cancelling = false,logout,prior = false) {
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
      const audited = await auditHead({db:archive,anchorBytes,integrityKey,mainDev,mainIno},db);
      assert.equal(audited.journalVerified,true);
      assert.equal(audited.snapshotVerified,true);
      if (cancelling && !logout && !audited.last) {
        const {version,position,commitment,snapshot} = anchor.genesis;
        assert.deepEqual([audited.version,audited.position,audited.commitment,audited.snapshot],
          [version,position,commitment,snapshot]);
        proof.predecessor = {version,position,commitment};
        return proof;
      }
      if (cancelling && logout) {
        const login = db.prepare("SELECT snapshot FROM posta_freshness_log WHERE operation_id=? AND operation_type='auth-session'").get(operationId);
        assert.equal(audited.snapshot,login.snapshot);
        assert.equal(db.prepare('SELECT 1 FROM logout_operations WHERE operation_id=?').get(logout.operationUuid),undefined);
        prior = audited.last.operation_id === operationId;
      } else if (cancelling) assert.equal(audited.snapshot,anchor.genesis.snapshot);
      if (prior) {
        const {version,position,commitment} = audited;
        return {...proof,predecessor:{version,position,commitment}};
      }
      const id = logout?.operationId ?? operationId;
      assert.equal(audited.last.operation_id,id);
      // A later V5 login reuses the logout audit path without a logout row.
      if (logout && !cancelling && logout.action === 'auth.logout') {
        const row = db.prepare('SELECT request_fingerprint FROM logout_operations WHERE operation_id=?').get(logout.operationUuid);
        assert.equal(row.request_fingerprint,logout.requestDigest);
      }
      proof.successor = db.prepare(`SELECT h.version,h.position,h.commitment FROM posta_freshness_head h
        JOIN posta_freshness_log l USING(version,position,commitment,snapshot)
        WHERE h.singleton=1 AND l.operation_type=? AND l.operation_id=?`).get(cancelling ? 'cancel-auth-session' : 'auth-session',id);
      for (const field of ['position','version','commitment']) assert.equal(proof.successor[field],audited[field]);
      if (!logout) {
        assert.equal(proof.successor.version,'44');
        assert.equal(proof.successor.position,'1');
      }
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
            const head = await auditHead({db:sealed,anchorBytes,integrityKey,mainDev,mainIno},db);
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
  const authHandlers = logout => ({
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
      assert.equal(request.payload.operationId,logout?.operationId ?? operationId);
      if (method === 'reserve' && logout) {
        Object.assign(proof,await auditCommit(false,logout,true));
      } else if (method === 'reserve') {
        const {version,position,commitment} = JSON.parse(pair.target.anchorBytes).genesis;
        proof.predecessor = {version,position,commitment};
        proof.authority = restart.authority;
        Object.assign(proof,storage);
      }
      if (method === 'confirm') {
        proof.successor = (await auditCommit(false,logout)).successor;
        commitment = proof.successor.commitment;
        assert.equal(commitment,request.payload.nextCommitment);
        if (drop === (logout ? 'logout-before-confirm' : 'before-confirm')) throw new Error('kill before remote confirmation');
      }
      await authorize({method,body,...proof});
      const outcome = await dispatch(method,request.payload);
      if (method === 'confirm' && drop === (logout ? 'logout-terminal-confirm' : 'terminal-confirm')) throw new Error('kill after remote confirm');
      const reply = buildOperationalV2AuthorityResponse(method,request,body,outcome);
      await authorize({reply});
      const lostReserve = logout ? drop === 'logout-terminal-cancel' :
        ['cancel-before-finalize','cancel-before-local','terminal-cancel'].includes(drop);
      if (drop === (logout ? 'logout-'+method : method) || (method === 'reserve' && lostReserve)) return Buffer.from('{}');
      return Buffer.from(JSON.stringify(reply));
    },
  });
  const handlers = authHandlers();
  const logoutHandlers = request => {
    const binding = bindOwnerSessionRequest(profile,request);
    assert.equal(binding.action,'auth.logout');
    return authHandlers(binding);
  };
  const repairs = [],forwarded = [];
  const cancelIntent = {...recovery,operationKind:'reconcile-uncommitted'};
  const recoveryChannel = (cancelling,terminal = false,logout) => ({
    logoutRecovery:!!logout,
    witness:request => restart.witness(request),
    async read(method,body,authorize) {
      repairs.push(method);
      const request = captureOperationalV2AuthorityRequest(method,JSON.parse(body));
      if (terminal) assert.ok(['observe','observeHead','observeFinalization'].includes(method));
      const proof = method === (terminal ? 'observe' : 'discoverPrepared') ? await auditCommit(cancelling,logout) : {};
      if (method === 'finalizeCancellation') {
        proof.successor = (await auditCommit(true,logout)).successor;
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
      if (drop === (logout ? 'logout-terminal-cancel' : 'terminal-cancel') && method === 'finalizeCancellation') {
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
  function logoutRecovery(request,terminal,cancelling=false) {
    const binding = bindOwnerSessionRequest(profile,request);
    assert.equal(binding.action,'auth.logout');
    const {operationId,operationUuid,requestDigest} = binding;
    const operationKind = cancelling ? 'reconcile-uncommitted' : 'reconcile-committed';
    return {recovery:{operationId,operationUuid,requestDigest,operationKind},
      channel:recoveryChannel(cancelling,terminal,binding)};
  }
  // A V5 login after the genesis login (lot E3): the authority predecessor is
  // the current journal tip, audited like a logout, never the anchor genesis.
  const reloginHandlers = request => {
    const binding = bindOwnerSessionRequest(profile,{...request,payload:{email:request.payload.email}});
    assert.notEqual(binding.action,'auth.logout');
    return authHandlers(binding);
  };
  return {common,login,handlers,logoutHandlers,reloginHandlers,logoutRecovery,writes,revisionHandlers,revisionCalls,confirmed:() => commitment,recovery,repair:recoveryChannel(false),
    terminal:recoveryChannel(false,true),cancelTerminal:recoveryChannel(true,true),
    cancel:recoveryChannel(true),cancelIntent,repairs,forwarded,journal:storage.journal};
}
