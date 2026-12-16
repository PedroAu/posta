import assert from 'node:assert/strict';
import {chmodSync,closeSync,copyFileSync,fstatSync,linkSync,openSync,readdirSync,readFileSync,readSync,
  renameSync,statSync,symlinkSync,unlinkSync,writeFileSync} from 'node:fs';
import {dirname} from 'node:path';
import test from 'node:test';
import {parseMainCheckpointMigrationLink,parseMainCheckpointMigrationSeal} from '../server/intake/main-checkpoint-migration-contract.mjs';
import {verifyPinnedOwnerRevisionOrigin} from '../server/intake/owner-revision-pinned.mjs';
import {substituteLegacyProof} from './helpers/owner-revision-pinned.mjs';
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
  const {link,seal} = pair.provenance;
  assert.throws(() => parseMainCheckpointMigrationLink(readFileSync(link.path)));
  assert.throws(() => parseMainCheckpointMigrationSeal(readFileSync(seal.path)));
  const before = readdirSync(directory);
  const stats = [source,target].map(a => statSync(a.path,{bigint:true}));
  let observed = false;
  const result = await verifyPinnedOwnerRevisionOrigin(session,client,{...pair,assertFence() {
    if (!observed && matchingFds(source).length === 2 && matchingFds(target).length === 2) observed = true;
    return true;
  }});
  assert.equal(observed,true);
  for (const entry of [link,seal]) {
    const first = Buffer.alloc(1);
    assert.equal(readSync(entry.fd,first),1);
    assert.equal(first.toString(),'{');
  }
  assert.deepEqual(calls.map(({method}) => method),['observeHead','observeFinalization']);
  assert.deepEqual(result,{catalogueVerified:true,genesisOnly:true,authorityCurrent:false,
    authorityHeadObserved:true,finalizationObserved:true,descriptorsVerified:true,migrationMaterialsVerified:true,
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
    {provenance:undefined}, {provenance:{link:pair.provenance.link}},
    {provenance:{link:pair.provenance.seal, seal:pair.provenance.link}},
    {provenance:{...pair.provenance, seal:{path:target.path,fd:target.fd}}},
    {provenance:{...pair.provenance, link:pair.provenance.seal}},
    {provenance:{...pair.provenance, activationPermitted:true}},
    {finalizationBytes:Buffer.from('{}')},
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
  for (const pin of [source,target,pair.provenance.link,pair.provenance.seal]) {
    const bytes = readFileSync(pin.path);
    function replace(content) {
      chmodSync(pin.path,0o600);
      writeFileSync(pin.path,content);
      chmodSync(pin.path,0o400);
    }
    // Byte 63 is in SQLite's user_version, outside the logical checkpoint.
    const altered = Buffer.from(bytes);
    altered[63] ^= 1;
    replace(altered);
    await refuse({});
    replace(bytes);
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

// Re-pin the modified material in a fresh V4 anchor and a matching FD6 session.
// This bypasses hash mismatch as a reason for refusal and exercises the MAC,
// format and source/target comparison themselves.
for (const [label, stage, mutate] of [
  ['wrong source key MAC','link', link => { link.sourceMac = '0'.repeat(64); }],
  ['wrong target key MAC','link', link => { link.targetMac = '0'.repeat(64); }],
  ['wrong seal key MAC','seal', seal => { seal.sealMac = '0'.repeat(64); }],
  ['different source anchor with valid MACs','statement', link => { link.sourceAnchorSha256 = '0'.repeat(64); }],
  ['different target bytes with valid MACs','statement', link => { link.targetFileSha256 = '0'.repeat(64); }],
  ['legacy V1 materials with valid MACs','files',substituteLegacyProof],
  ['old V1 seal protocol','seal', seal => { seal.protocol = 'POSTA_MAIN_CHECKPOINT_MIGRATION_SEAL_V1'; }],
  ['candidate proof','statement', link => {
    link.protocol = 'POSTA_MAIN_RECEIPT_CANDIDATE_LINK_V1';
    link.candidateOnly = true;
  }],
  ['activation flag','statement', link => { link.activationPermitted = true; }],
]) test('sealed MAIN rejects re-anchored '+label, linux, async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  let changed = false;
  const {session,client,pair,calls} = await createOwnerRevisionOrigin(t,{physical:true,changeProof(kind, value) {
    if (kind === stage) { mutate(value); changed = true; }
  }});
  assert.equal(changed,true);
  await assert.rejects(verifyPinnedOwnerRevisionOrigin(session,client,pair));
  assert.deepEqual(calls,[]);
  onlyBorrowed(pair);
});

test('migration proof replacement during the external observation stops the audit',linux,async t => {
  if (isolateOwnerRevision(t,import.meta.url)) return;
  const {session,pair,calls,connect} = await createOwnerRevisionOrigin(t,{physical:true});
  const {link} = pair.provenance;
  const client = await connect({mutateReply(method,bytes) {
    if (method === 'observeHead') {
      renameSync(link.path,link.path+'.old');
      copyFileSync(link.path+'.old',link.path);
    }
    return bytes;
  }});
  await assert.rejects(verifyPinnedOwnerRevisionOrigin(session,client,pair));
  assert.deepEqual(calls.map(call => call.method),['observeHead']);
  assert.notEqual(statSync(link.path,{bigint:true}).ino, identity(link)[1]);
  onlyBorrowed(pair);
});
