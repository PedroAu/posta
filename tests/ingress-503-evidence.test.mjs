import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {unsubscribeEvidencePair,matchUnsubscribeEvidence} from '../server/intake/experimental-unsubscribe-evidence.mjs';
import {prepareEvidence,reserveEvidenceNotice,captureEvidence,recoverEvidence} from './helpers/ingress-503-evidence.mjs';
import {initializeSupervisor,supervisorAllows} from './helpers/ingress-consent-supervisor.mjs';
import {fixtureReference} from './helpers/ingress-recovery-main-fixture.mjs';

const input = {installationId:'i',tenantId:'t',lookupKey:Buffer.alloc(32,31),proofKey:Buffer.alloc(32,32),token:'ab'.repeat(32)};
const value = {deliveryId:'e'.repeat(64),reference:fixtureReference()};
const code = () => unsubscribeEvidencePair(input);

function lab(t) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()),'posta-evidence-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const root = initializeSupervisor({dir});
  prepareEvidence(root,input.token,value);
  reserveEvidenceNotice(root);
  return root;
}

test('503 evidence uses two independently framed HMACs for exact bearer bytes',() => {
  process.env.NODE_ENV = 'production';
  assert.throws(code);
  process.env.NODE_ENV = 'test';
  // Derived independently using Python struct.pack(">I", len(...)) and hmac.digest.
  assert.equal(code().toString('hex'),
    'a8e693486d13312437b1c81d7c63e715da1cdf860d36a6f8cb946a5136d8ff2c'+
    '04f5f923ba5d87c9adcca6ae9fc3f149cbb619d8792c6108e8d6e7f3efdd79e9');
  for (const change of [{proofKey:input.lookupKey},{token:input.token.toUpperCase()},
    {token:input.token+' '},{token:'0'.repeat(63)},{tenantId:''},{extra:true}]) {
    assert.throws(() => unsubscribeEvidencePair({...input,...change}));
  }
});

test('503 evidence refuses ambiguous references, digest collisions and cross-tenant lookup',() => {
  process.env.NODE_ENV = 'test';
  const proof = code();
  const row = {...value,pair:proof};
  const archived = matchUnsubscribeEvidence(proof,[row]);
  archived.reference.fill(0);
  assert.deepEqual(matchUnsubscribeEvidence(proof,[row]),value);
  const other = unsubscribeEvidencePair({...input,tenantId:'other'});
  const modified = Buffer.from(proof);
  modified[0] ^= 1;
  for (const rows of [[],[row,row],[{...row,pair:other}],[row,{...row,pair:other}],
    [{...row,pair:modified},row],[{...row,reference:Buffer.alloc(16385)}],[{...row,reference:Buffer.alloc(0)}]]) {
    assert.throws(() => matchUnsubscribeEvidence(proof,rows));
  }
  const unrelated = unsubscribeEvidencePair({...input,token:'f'.repeat(64)});
  for (const position of [0,32]) {
    const collision = Buffer.from(unrelated);
    collision[position] ^= 1;
    assert.throws(() => matchUnsubscribeEvidence(proof,[row,{...row,pair:unrelated},{...row,pair:collision}]));
  }
  assert.throws(() => matchUnsubscribeEvidence(proof,[row,{pair:unrelated}]));
  assert.deepEqual(matchUnsubscribeEvidence(proof,[row,{...row,pair:unrelated,deliveryId:'f'.repeat(64)}]),value);
  let invoked = false;
  assert.throws(() => matchUnsubscribeEvidence(proof,[{...row,get pair() { invoked = true; return proof; }}]));
  assert.equal(invoked,false);
});

test('lost capture, different bearer and cross-generation proof retain the independent veto',t => {
  process.env.NODE_ENV = 'test';
  const first = lab(t), next = lab(t);
  const good = captureEvidence(first,input.token,'manual');
  assert.throws(() => recoverEvidence(next,good));
  assert.throws(() => reserveEvidenceNotice(first));
  assert.throws(() => captureEvidence(first,input.token,'manual'));
  const miss = captureEvidence(next,'c'.repeat(64),'manual');
  assert.throws(() => recoverEvidence(next,miss));
  assert.throws(() => recoverEvidence(next,good));
  assert.throws(() => recoverEvidence(first,miss));
  assert.deepEqual(recoverEvidence(first,good),value);
  assert.equal(supervisorAllows(first),false);
  assert.equal(supervisorAllows(next),false);
});

test('recovery authenticates the frozen index, notice, mode and terminal pin before revealing a reference',t => {
  process.env.NODE_ENV = 'test';
  const root = lab(t);
  const pin = captureEvidence(root,input.token,'one-click');
  const path = join(root.dir,'notice.sqlite');
  const bytes = readFileSync(path);
  for (const field of [input.token,value.reference,value.deliveryId,'person@example.invalid']) {
    assert.equal(bytes.includes(field),false);
  }
  const db = new DatabaseSync(path);
  try {
    for (const [table,column] of [['evidence_index','ciphertext'],['evidence_index','tag'],
      ['evidence_index','nonce'],['evidence_notice','id'],['evidence_notice','signature'],
      ['evidence_capture','mode'],['evidence_capture','tag'],['evidence_capture','nonce']]) {
      const original = db.prepare('SELECT '+column+' AS v FROM '+table).get().v;
      const update = db.prepare('UPDATE '+table+' SET '+column+'=?');
      update.run(typeof original === 'string' ? 'manual' : Buffer.alloc(original.length));
      assert.throws(() => recoverEvidence(root,pin));
      assert.equal(supervisorAllows(root),false);
      update.run(original);
      assert.deepEqual(recoverEvidence(root,pin),value);
    }
  } finally { db.close(); }
});

test('repeated requests share one historical reference but not a nonce or occurrence',t => {
  process.env.NODE_ENV = 'test';
  const root = lab(t);
  const first = captureEvidence(root,input.token,'manual');
  assert.throws(() => reserveEvidenceNotice(root,'0'.repeat(64)));
  reserveEvidenceNotice(root,first);
  // An earlier valid pin cannot attest an incomplete later notice.
  assert.throws(() => recoverEvidence(root,first));
  const final = captureEvidence(root,input.token,'one-click');
  assert.notEqual(final,first);
  assert.throws(() => recoverEvidence(root,first));
  for (const seq of [1,2]) assert.deepEqual(recoverEvidence(root,final,seq),value);
  assert.throws(() => recoverEvidence(root,final,3));
  const db = new DatabaseSync(join(root.dir,'notice.sqlite'));
  try {
    assert.equal(db.prepare('SELECT count(DISTINCT nonce) AS n FROM evidence_capture').get().n,2);
    const rows = db.prepare('SELECT nonce,ciphertext,tag FROM evidence_capture ORDER BY seq').all();
    for (const i of [0,1]) {
      const {nonce,ciphertext,tag} = rows[1-i];
      db.prepare('UPDATE evidence_capture SET nonce=?,ciphertext=?,tag=? WHERE seq=?').run(nonce,ciphertext,tag,i+1);
    }
    assert.throws(() => recoverEvidence(root,final,1));
    assert.throws(() => recoverEvidence(root,final,2));
    assert.equal(supervisorAllows(root),false);
  } finally { db.close(); }
});

for (const fault of ["ABORT,'injected failure'",'IGNORE']) {
test('notice insertion failure rolls back the pending bit and leaves an independent refusal: '+fault,t => {
  process.env.NODE_ENV = 'test';
  const dir = mkdtempSync(join(realpathSync(tmpdir()),'posta-evidence-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const root = initializeSupervisor({dir});
  prepareEvidence(root,input.token,value);
  const db = new DatabaseSync(join(dir,'notice.sqlite'));
  try {
    db.exec(`CREATE TRIGGER fail_notice BEFORE INSERT ON evidence_notice
      WHEN (SELECT pending FROM veto WHERE singleton=1)=1
      BEGIN SELECT RAISE(${fault}); END`);
    assert.throws(() => reserveEvidenceNotice(root));
    assert.equal(db.prepare('SELECT pending FROM veto').get().pending,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_notice').get().n,0);
    assert.equal(supervisorAllows(root),false);
    assert.throws(() => recoverEvidence(root,'0'.repeat(64)));
  } finally { db.close(); }
});
}

for (const statement of ['UPDATE ON veto', 'INSERT ON evidence_notice']) {
  test('ignored write cannot count a second occurrence with the veto already pending: ' + statement, t => {
    process.env.NODE_ENV = 'test';
    const root = lab(t);
    const pin = captureEvidence(root,input.token,'manual');
    const db = new DatabaseSync(join(root.dir,'notice.sqlite'));
    try {
      const readNotices = () => db.prepare('SELECT * FROM evidence_notice ORDER BY seq').all();
      const original = readNotices();
      db.exec(`CREATE TRIGGER ignore_second BEFORE ${statement} BEGIN SELECT RAISE(IGNORE); END`);
      assert.throws(() => reserveEvidenceNotice(root,pin));
      assert.equal(db.prepare('SELECT pending FROM veto').get().pending,1);
      assert.deepEqual(readNotices(),original);
      assert.equal(readFileSync(join(root.dir,'unavailable')).length,0);
      assert.equal(supervisorAllows(root),false);
      assert.throws(() => recoverEvidence(root,pin));
    } finally { db.close(); }
  });
}
