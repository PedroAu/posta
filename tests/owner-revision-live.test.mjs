import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {chmodSync,closeSync,copyFileSync,openSync,readFileSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {captureOperationalAuthRequest,inspectOperationalAuthRequest} from '../server/intake/operational-auth-domain.mjs';
import {inspectPinnedOwnerRevision,verifyPinnedOwnerRevisionLive,verifyPinnedOwnerRevisionSession} from '../server/intake/owner-revision-pinned.mjs';
import {setup,login,isolateOwnerRevision,holdReader,inspectRequest,assertRevisionInspection} from './helpers/owner-revision-live.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};

test('live WAL follows login through a pending confirmation, restart and checkpoint',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t);
  const {session,client,pair,connect,calls} = fixture;
  const report = await verifyPinnedOwnerRevisionLive(session,client,pair);
  assert.equal(report.headVersion,'42');
  const {path} = pair.active, release = await holdReader(t,path);
  const original = readFileSync(path);
  const {cookie,commitment,confirm} = await login(fixture);
  assert.ok(statSync(path+'-wal').size > 0);
  assert.ok(original.equals(readFileSync(path)));
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,pair),/indisponíveis/);
  assert.equal(calls.at(-1).method,'observeHead');
  assert.equal(calls.at(-1).request.payload.previousCommitment,commitment);
  await confirm();
  const current = await verifyPinnedOwnerRevisionLive(session,await connect(),pair);
  assert.deepEqual(current,{catalogueVerified:true,genesisOnly:false,authorityCurrent:false,
    grant:false,admission:false,ack:false,send:false,authorityHeadObserved:true,finalizationObserved:true,
    headVersion:'44',headPosition:'1',activeWalVerified:true,descriptorsVerified:true,migrationMaterialsVerified:true});
  for (const {request} of calls.slice(-2)) assert.deepEqual({...request.payload},{
    expectedVersion:'44',previousPosition:'1',previousCommitment:commitment,
  });
  const inspection = {operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{}};
  const inspectedHead = await verifyPinnedOwnerRevisionSession(session,await connect(),pair,inspection);
  assert.deepEqual(inspectedHead,{...current,ownerSessionVerified:true});
  await assert.rejects(verifyPinnedOwnerRevisionSession(session,await connect(),pair,
    {...inspection,session:randomBytes(32).toString('hex')}));
  assert.ok(original.equals(readFileSync(path)));
  await release();
  const reopened = new DatabaseSync(path);
  try {
    const inspected = inspectOperationalAuthRequest(reopened,JSON.parse(pair.target.anchorBytes),
      captureOperationalAuthRequest({operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{}}));
    assert.equal(inspected.user.id,pair.selection.archive.actor);
    assert.equal(reopened.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
  } finally { reopened.close(); }
  assert.ok(!original.equals(readFileSync(path)));
  assert.deepEqual(await verifyPinnedOwnerRevisionSession(session,await connect(),pair,
    {...inspection,operationId:randomUUID()}),inspectedHead);

  // Restore a valid old WAL-mode image on the very same negotiated inode.
  // Its local genesis is authentic but the external authority has advanced.
  const cleanup = new DatabaseSync(path);
  cleanup.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  cleanup.close();
  writeFileSync(path,original);
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,await connect(),pair),/indisponíveis/);
  assert.equal(calls.at(-1).request.payload.previousCommitment,pair.verifiedHandover.payload.newGenesis.commitment);
});

test('live audit rejects a wrong key, an unselected copy, a sidecar alias and loss of the archive',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {session,client,pair,calls} = await setup(t);
  const reject = fields => assert.rejects(verifyPinnedOwnerRevisionLive(session,client,{...pair,...fields}),/indisponíveis/);
  await reject({authFingerprintKey:Buffer.alloc(32,34)});
  const path = pair.active.path+'.copy';
  copyFileSync(pair.active.path,path);
  const fd = openSync(path,'r');
  try { await reject({active:{fd,path}}); } finally { closeSync(fd); }
  symlinkSync(path,pair.active.path+'-wal');
  try { await reject({}); } finally { unlinkSync(pair.active.path+'-wal'); }
  let revoked = false;
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,{...pair,assertFence() {
    if (!revoked && calls.length) {
      revoked = true;
      chmodSync(pair.provenance.seal.path,0o600);
    }
    return true;
  }}),/indisponíveis/);
  assert.equal(revoked,true);
  assert.deepEqual(calls.map(item => item.method),['observeHead']);
});

test('an authenticated login cannot change campaign data under the auth-session journal type',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t);
  const {session,client,pair,calls} = fixture;
  const {confirm} = await login(fixture,{change:db => db.exec("UPDATE entities SET data='{} ' WHERE kind='campaigns'")});
  await confirm();
  await assert.rejects(verifyPinnedOwnerRevisionLive(session,client,pair),/indisponíveis/);
  assert.equal(calls.length,0);
});

test('an authenticated head cannot bind a login saved with a different UUID',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t);
  const {session,client,pair,calls} = fixture;
  const {cookie,confirm} = await login(fixture,{mismatch:true});
  await confirm();
  const inspection = {operation:'auth.inspect',operationId:randomUUID(),session:cookie.token,payload:{}};
  await assert.rejects(verifyPinnedOwnerRevisionSession(session,client,pair,inspection),/indisponíveis/);
  assert.deepEqual(calls.map(item => item.method),['observeHead','observeFinalization']);
});

function unavailable(attempt,status) {
  return assert.rejects(attempt,error => {
    assert.equal(error.message,'Operação indisponível.');
    assert.deepEqual({...error},{status});
    assert.equal(error.cause,undefined);
    return true;
  });
}

test('owner inspection reads the original 0018 revision only after confirmed login, across WAL checkpoint',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t,{revision:true});
  const {pair,session,client,connect,revision,calls} = fixture;
  const release = await holdReader(t,pair.active.path);
  const {cookie,confirm} = await login(fixture);
  const request = inspectRequest(cookie,revision);
  await unavailable(inspectPinnedOwnerRevision(session,client,pair,request),503);
  assert.deepEqual(calls.map(call => call.method),['observeHead']);
  await confirm();
  const hot = await inspectPinnedOwnerRevision(session,await connect(),pair,request);
  assertRevisionInspection(hot,revision);
  assert.ok(!hot.inspection.includes(cookie.token));
  await release();
  const db = new DatabaseSync(pair.active.path);
  try {
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM campaign_revision_receipts').get().n,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM campaign_approvals').get().n,0);
  } finally { db.close(); }
  const checked = await inspectPinnedOwnerRevision(session,await connect(),pair,inspectRequest(cookie,revision));
  assert.deepEqual(checked,hot);
  assert.deepEqual(calls.map(call => call.method),
    ['observeHead','observeHead','observeFinalization','observeHead','observeFinalization']);
});

test('owner inspection scopes campaign and revision errors to a verified session',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t,{revision:true});
  const {pair,session,connect,revision} = fixture;
  const {cookie,confirm} = await login(fixture);
  await confirm();
  const inspect = async request => inspectPinnedOwnerRevision(session,await connect(),pair,request);
  await unavailable(inspect(inspectRequest(cookie,revision,{campaign:'campaign:other'})),403);
  await unavailable(inspect(inspectRequest(cookie,revision,{revision:randomUUID()})),404);
  await unavailable(inspect(inspectRequest({token:randomBytes(32).toString('hex')},revision)),401);
  await unavailable(inspect(inspectRequest({token:'malformed'},revision)),401);
});

test('owner inspection discards the projection and a forged 404 on final guard loss',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const fixture = await setup(t,{revision:true});
  const {pair,session,connect,revision,calls} = fixture;
  const {cookie,confirm} = await login(fixture);
  await confirm();
  const request = inspectRequest(cookie,revision);
  // Measure the same audit on the same frozen snapshot, without relying on
  // implementation-specific counts of tree, journal or descriptor checks.
  let checks = 0;
  const result = await inspectPinnedOwnerRevision(session,await connect(),
    {...pair,assertFence() { checks++; return true; }},request);
  assertRevisionInspection(result,revision);
  let remaining = checks;
  await unavailable(inspectPinnedOwnerRevision(session,await connect(),{...pair,assertFence() {
    if (--remaining === 0) throw Object.assign(new Error(cookie.token),{status:404});
    return true;
  }},request),503);
  assert.equal(remaining,0);
  assert.deepEqual(calls.map(call => call.method),['observeHead','observeFinalization','observeHead','observeFinalization']);
});
