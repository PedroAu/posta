import assert from 'node:assert/strict';
import {chmodSync,closeSync,copyFileSync,fstatSync,linkSync,openSync,readdirSync,readSync,
  renameSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import test from 'node:test';
import {verifyPinnedOwnerRevisionOrigin} from '../server/intake/owner-revision-pinned.mjs';
import {createOwnerRevisionOrigin,isolateOwnerRevision} from './helpers/owner-revision-origin.mjs';

const linux = {skip:process.platform !== 'linux' || process.getuid() === 0};
const identity = ({fd}) => {
  const {dev,ino} = fstatSync(fd,{bigint:true});
  return [dev,ino];
};
function matchingFds(entry) {
  const [dev,ino] = identity(entry);
  return readdirSync('/proc/self/fd').map(Number).filter(n => {
    try {
      const stat = fstatSync(n,{bigint:true});
      return stat.dev === dev && stat.ino === ino;
    } catch (error) {
      if (error.code !== 'EBADF') throw error;
      return false;
    }
  });
}
function onlyBorrowed(pair) {
  for (const entry of [pair.source,pair.target]) {
    assert.deepEqual(matchingFds(entry),[entry.fd]);
    assert.ok(entry.integrityKey.some(byte => byte !== 0));
  }
}

test('sealed MAIN audit pins both SQLite handles and closes them after authority observations',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {session,client,pair,calls} = await createOwnerRevisionOrigin(t,{physical:true});
  const {source,target} = pair;
  const directory = dirname(target.path);
  const before = readdirSync(directory);
  const stats = [source,target].map(a => statSync(a.path,{bigint:true}));
  let observed = false;
  const result = await verifyPinnedOwnerRevisionOrigin(session,client,{...pair,assertFence() {
    if (!observed && matchingFds(source).length === 2 && matchingFds(target).length === 2) observed = true;
    return true;
  }});
  assert.equal(observed,true);
  assert.deepEqual(calls.map(({method}) => method),['observeHead','observeFinalization']);
  assert.deepEqual(result,{catalogueVerified:true,genesisOnly:true,authorityCurrent:false,
    authorityHeadObserved:true,finalizationObserved:true,descriptorsVerified:true,
    grant:false,admission:false,ack:false,send:false});
  onlyBorrowed(pair);
  assert.deepEqual(readdirSync(directory),before);
  for (const [i,entry] of [source,target].entries()) {
    const current = statSync(entry.path,{bigint:true});
    for (const field of ['ino','dev','size','ctimeNs','mtimeNs']) assert.equal(current[field],stats[i][field]);
  }
  assert.throws(() => readSync(35,Buffer.alloc(1)),{code:'EAGAIN'});
});

test('sealed MAIN rejects swapped or writable handles, sidecars, aliases, stale pins and lost custody',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {session,client,pair,calls} = await createOwnerRevisionOrigin(t,{physical:true});
  const {source,target} = pair;
  const refuse = async change => {
    await assert.rejects(verifyPinnedOwnerRevisionOrigin(session,client,{...pair,...change}),
      /Cópias de revisão indisponíveis/);
    onlyBorrowed(pair);
  };
  for (const change of [
    {target:source}, {source:target}, {source:{...source,fd:target.fd}},
    {target:{...target,path:source.path}}, {source:{...source,db:null}},
    {target:{...target,anchorBytes:source.anchorBytes}}, {source:{...source,integrityKey:target.integrityKey}},
    {assertFence:async () => true},{assertFence:() => undefined},
  ]) await refuse(change);
  for (const entry of [source,target]) {
    for (const suffix of ['-journal','-wal','-shm']) {
      writeFileSync(entry.path+suffix,'');
      await refuse({});
      unlinkSync(entry.path+suffix);
    }
    const alias = entry.path+'.alias';
    symlinkSync(entry.path,alias);
    await refuse({[entry === source ? 'source' : 'target']:{...entry,path:alias}});
    unlinkSync(alias);
    linkSync(entry.path,alias);
    await refuse({});
    unlinkSync(alias);
    chmodSync(entry.path,0o600);
    await refuse({});
    const fd = openSync(entry.path,'r+');
    try {
      chmodSync(entry.path,0o400);
      await assert.rejects(verifyPinnedOwnerRevisionOrigin(session,client,
        {...pair,[entry === source ? 'source' : 'target']:{...entry,fd}}));
    } finally { closeSync(fd); }
  }
  let swapped = false;
  await refuse({assertFence() {
    if (!swapped && matchingFds(target).length === 2) {
      renameSync(target.path,target.path+'.saved');
      copyFileSync(target.path+'.saved',target.path);
      swapped = true;
    }
    return true;
  }});
  assert.equal(swapped,true);
  assert.notEqual(statSync(target.path,{bigint:true}).ino,identity(target)[1]);
  await refuse({});
  assert.deepEqual(calls,[]);
});

test('a changed source while awaiting the head prevents finalization and releases SQLite',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {session,pair,calls,connect} = await createOwnerRevisionOrigin(t,{physical:true});
  const {source} = pair;
  let altered = false;
  const client = await connect({mutateReply(method,bytes) {
    assert.equal(method,'observeHead');
    assert.equal(matchingFds(source).length,2);
    writeFileSync(source.path+'-wal','late');
    altered = true;
    return bytes;
  }});
  await assert.rejects(verifyPinnedOwnerRevisionOrigin(session,client,pair));
  assert.equal(altered,true);
  assert.deepEqual(calls.map(({method}) => method),['observeHead']);
  onlyBorrowed(pair);
});
