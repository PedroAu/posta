import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import test from 'node:test';
import {bindOwnerAuthRequest,bindOwnerSessionRequest} from '../server/intake/owner-revision-operation.mjs';
import {findSessionUser} from '../server/session-identity.mjs';
import {operationalAuthAuthorityId} from '../server/intake/operational-auth-domain.mjs';
import {parseMainCheckpointAnchor} from '../server/intake/main-checkpoint-v2-anchor.mjs';
import {
  canonicalOwnerSessionAnchorBytes, parseOwnerSessionAnchor, openOwnerSessionProfile, closeOwnerSessionProfile,
  ownerSessionContext, ownerSessionFingerprint, ownerSessionReference, ownerSessionMarker, deriveOwnerLoginToken,
} from '../server/intake/owner-session-profile.mjs';
import {selection as archive} from './helpers/owner-revision-snapshots.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const rejected = /^Error: Perfil de sessão do titular indisponível\.$/;
const ok = () => true;
// Fixed synthetic vectors generated independently with Python hashlib.scrypt
// (N=16384,r=8,p=1,dklen=64), compact UTF-8 JSON tuples and hmac.digest.
const login = Object.freeze({
  password:'ensaio-ç', operationId:'00112233-4455-4677-8899-aabbccddeeff',
  saved:'1a'.repeat(16) + ':8259ef18d3f33789c6b312af527465ec634ef9eb0bd204e7b3fa3e68bbc52b52' +
    '4f80cb89ca0599f8dafd8ab249e4bbc5c54a59437d7b3a657b2c930d1f7ddb45',
});
const token = '9ac8251be509a1381766bbebfd7ec3d0a2534ea07e3c358fa1675088da295f52';
const reference = '36d03b35c5ef24bdfc52734c4619484067f94f8d38f032bad71de2129b6bafb5';
const fingerprint = '7e97babd0cbb0effc4125c50a43327ca3f8c100807825766d675208dcbce1b48';

function materials() {
  const issueKey = Buffer.alloc(32,17), lookupKey = Buffer.alloc(32,33);
  const {installationId,storeId,tenantId,generationId,epochId,policyVersion,mainDev,mainIno} = archive;
  const anchorBytes = canonicalOwnerSessionAnchorBytes({
    protocol:'POSTA_INTAKE_MAIN_ANCHOR_V5', installationId, storeId, tenantId, generationId, epochId, policyVersion,
    mainDev, mainIno, mainPath:'/var/lib/posta-intake-coordinator/main.sqlite', integrityKeySha256:sha(Buffer.alloc(32,49)),
    genesis:{position:'0',version:'0',commitment:sha('commitment'),snapshot:sha('snapshot')},
    maxRows:10, maxBytes:1024, maxJournalEntries:20, ownerEmail:'owner@example.invalid',
    checkpoint:{protocol:'POSTA_MAIN_MERKLE_V2',genesisRoot:sha('snapshot'),schemaHash:sha('schema'),
      indexCatalogHash:sha('index'),migrationSealSha256:sha('seal'),migrationLinkSha256:sha('link')},
    sessionProfile:'owner-ref-v1', issueKeyId:'issue-lab', issueKeySha256:sha(issueKey),
    lookupKeyId:'lookup-lab', lookupKeySha256:sha(lookupKey),
  });
  const selection = {archive:{...archive,anchorSha256:sha(anchorBytes)},activeMainDev:'0',activeMainIno:'3'};
  return {anchorBytes,selection,issueKey,lookupKey};
}

function open(t,data = materials()) {
  const profile = openOwnerSessionProfile(data);
  t.after(() => closeOwnerSessionProfile(profile));
  return profile;
}

test('V5 is canonical, strict, domain-separated and closed to earlier parsers', () => {
  const {anchorBytes} = materials();
  const anchor = parseOwnerSessionAnchor(anchorBytes);
  assert.deepEqual(canonicalOwnerSessionAnchorBytes(anchor),anchorBytes);
  assert.throws(() => parseMainCheckpointAnchor(anchorBytes));
  for (const change of [
    {protocol:'POSTA_INTAKE_MAIN_ANCHOR_V4'}, {sessionProfile:'owner-ref-v2'}, {mainIno:'0'},
    {lookupKeyId:anchor.issueKeyId}, {issueKeyId:'invalid key'}, {lookupKeyId:''},
    {issueKeySha256:anchor.lookupKeySha256}, {issueKeySha256:anchor.integrityKeySha256},
    {lookupKeySha256:anchor.integrityKeySha256}, {issueKeySha256:'A'.repeat(64)}, {lookupKeySha256:'f'},
    {authFingerprintKeyId:undefined}, {ownerEmail:'Owner@example.invalid'},
    {genesis:{...anchor.genesis,snapshot:sha('wrong')}}, {checkpoint:{...anchor.checkpoint,extra:undefined}},
  ]) assert.throws(() => canonicalOwnerSessionAnchorBytes({...anchor,...change}),rejected);
  let called = false;
  const injected = {...anchor,genesis:{...anchor.genesis,get position() { called = true; return '0'; }}};
  assert.throws(() => canonicalOwnerSessionAnchorBytes(injected),rejected);
  assert.equal(called,false);
  for (const bytes of [anchorBytes.subarray(0,-1), Buffer.concat([anchorBytes,Buffer.from(' ')]),
    Buffer.from(anchorBytes.toString().replace('{','{"sessionProfile":"owner-ref-v1",')),
    Buffer.from(JSON.stringify({...anchor,lookupKeyId:undefined})+'\n')]) {
    assert.throws(() => parseOwnerSessionAnchor(bytes),rejected);
  }
});

test('opening pins both private keys, exact archive identity, anchor bytes and distinct live inode', () => {
  const data = materials();
  const {selection,issueKey,lookupKey} = data;
  const altered = field => ({...selection,archive:{...selection.archive,...field}});
  for (const change of [
    {issueKey:lookupKey,lookupKey:issueKey}, {issueKey:issueKey.subarray(1)}, {lookupKey:Buffer.alloc(33)},
    {issueKey:new Uint8Array(issueKey)}, {lookupKey:Buffer.from(new SharedArrayBuffer(32))},
    {selection:selection.archive}, {selection:{...selection,activeMainIno:archive.mainIno}}, {extra:true},
    ...[{anchorSha256:sha('other')},{installationId:'other'},{tenantId:'other'},{generationId:'other'},
      {epochId:'other'},{policyVersion:'other'},{mainIno:'5'},{mainDev:'1'},{schemaVersion:'0018'}]
      .map(field => ({selection:altered(field)})),
  ]) assert.throws(() => openOwnerSessionProfile({...data,...change}),rejected);
});

test('login vectors survive repeated verification and caller key disposal, no stored value is a bearer', async t => {
  const data = materials(), profile = open(t,data);
  const context = ownerSessionContext(profile);
  assert.deepEqual(context,{anchor:JSON.parse(data.anchorBytes),selection:data.selection});
  for (const item of [profile,context,context.anchor,context.anchor.genesis,context.anchor.checkpoint,
    context.selection,context.selection.archive]) assert.ok(Object.isFrozen(item));
  data.issueKey.fill(0);
  data.lookupKey.fill(0);
  data.anchorBytes.fill(0);
  data.selection.archive.actor = 'other';
  assert.equal(context.selection.archive.actor,archive.actor);
  let checks = 0;
  assert.equal(await deriveOwnerLoginToken(profile,login,() => { checks++; return true; }),token);
  assert.equal(checks,3);
  assert.equal(await deriveOwnerLoginToken(profile,login,ok),token);
  assert.notEqual(await deriveOwnerLoginToken(profile,{...login,operationId:randomUUID()},ok),token);
  assert.equal(ownerSessionReference(profile,token),reference);
  assert.equal(ownerSessionFingerprint(profile,reference),fingerprint);
  const marker = ownerSessionMarker(reference);
  assert.equal(marker,'\u001fowner-ref-v1:'+reference);
  assert.equal(findSessionUser(null,marker,0),undefined);
  for (const input of [reference,fingerprint]) assert.notEqual(ownerSessionReference(profile,input),reference);
  for (const input of [marker,token.toUpperCase(),token+' ',null,Buffer.from(token)]) {
    assert.throws(() => ownerSessionReference(profile,input),rejected);
    assert.throws(() => ownerSessionFingerprint(profile,input),rejected);
    assert.throws(() => ownerSessionMarker(input),rejected);
  }
  const other = materials();
  other.selection.archive.campaign = 'campaign:2';
  const second = open(t,other);
  assert.notEqual(await deriveOwnerLoginToken(second,login,ok),token);
  assert.notEqual(ownerSessionReference(second,token),reference);
  assert.notEqual(ownerSessionFingerprint(second,reference),fingerprint);
});

test('forgery, copying and closing cannot retain profile access', async t => {
  const profile = open(t);
  assert.equal(JSON.stringify(profile),'{}');
  closeOwnerSessionProfile(profile);
  closeOwnerSessionProfile(profile);
  for (const invalid of [profile,{},null,new Proxy(profile,{}),structuredClone(profile)]) {
    assert.throws(() => ownerSessionContext(invalid),rejected);
    assert.throws(() => ownerSessionReference(invalid,token),rejected);
    assert.throws(() => ownerSessionFingerprint(invalid,reference),rejected);
    await assert.rejects(deriveOwnerLoginToken(invalid,login,ok),rejected);
  }
});

test('no token on wrong password, malformed credential, unexpected input or non-synchronous guard', async t => {
  const profile = open(t);
  for (const change of [{password:'wrong'}, {password:login.saved}, {saved:'invalid'},
    {password:'x'.repeat(201)}, {operationId:login.operationId.toUpperCase()}, {extra:true}]) {
    await assert.rejects(deriveOwnerLoginToken(profile,{...login,...change},ok),rejected);
  }
  for (const guard of [undefined,async () => true,() => Promise.resolve(true),() => 1,
    () => { throw new Error(login.password); }]) {
    await assert.rejects(deriveOwnerLoginToken(profile,login,guard),rejected);
  }
});

test('guard and profile must remain live across both KDF boundaries, even inside final callback', async t => {
  for (const stop of [1,2,3]) {
    const profile = open(t);
    let checks = 0;
    await assert.rejects(deriveOwnerLoginToken(profile,login,() => ++checks !== stop),rejected);
    assert.equal(checks,stop);
    checks = 0;
    await assert.rejects(deriveOwnerLoginToken(profile,login,() => {
      if (++checks === stop) {
        if (stop === 3) closeOwnerSessionProfile(profile);
        else queueMicrotask(() => closeOwnerSessionProfile(profile));
      }
      return true;
    }),rejected);
    assert.equal(checks,stop);
  }
});

test('V5 supervisor pins separate the password-free login digest from the logout reference', t => {
  const profile = open(t);
  const {anchor,selection} = ownerSessionContext(profile);
  const request = {operation:'auth.login',operationId:login.operationId,session:'',payload:{email:anchor.ownerEmail}};
  const logout = {operation:'auth.logout',operationId:randomUUID(),session:token,payload:{}};
  const first = bindOwnerSessionRequest(profile,request);
  const last = bindOwnerSessionRequest(profile,logout);
  assert.equal(first.requestDigest,sha(JSON.stringify(['posta/login-request/v1',anchor.ownerEmail])));
  // Only the FD6 action separates V5: the supervisor grants it on the charged
  // login pair. The authority ID stays in the journal's shared auth.login domain.
  assert.equal(first.action,'auth.login.v5');
  assert.equal(last.action,'auth.logout');
  assert.equal(first.operationId,operationalAuthAuthorityId(anchor,request));
  assert.notEqual(first.requestDigest,fingerprint);
  assert.equal(last.requestDigest,reference);
  assert.equal(JSON.stringify(last).includes(token),false);
  assert.throws(() => bindOwnerSessionRequest(profile,{...request,payload:{...request.payload,password:login.password}}));
  assert.throws(() => bindOwnerSessionRequest(profile,{...logout,session:ownerSessionMarker(reference)}));
  assert.throws(() => bindOwnerAuthRequest(selection,anchor,request));
  assert.throws(() => bindOwnerAuthRequest(selection,anchor,logout,Buffer.alloc(32,33)));
  closeOwnerSessionProfile(profile);
  assert.throws(() => bindOwnerSessionRequest(profile,logout));
});
