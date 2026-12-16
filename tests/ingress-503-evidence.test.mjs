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

function lab(t,mode='manual') {
  const dir = mkdtempSync(join(realpathSync(tmpdir()),'posta-evidence-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const root = initializeSupervisor({dir});
  prepareEvidence(root,input.token,value);
  const occurrence = reserveEvidenceNotice(root,mode);
  return {root,occurrence};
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
  const good = captureEvidence(first.root,input.token,first.occurrence);
  assert.throws(() => recoverEvidence(next.root,good,first.occurrence.signature));
  assert.throws(() => reserveEvidenceNotice(first.root,'manual'));
  assert.throws(() => captureEvidence(first.root,input.token,first.occurrence));
  const miss = captureEvidence(next.root,'c'.repeat(64),next.occurrence);
  assert.throws(() => recoverEvidence(next.root,miss,next.occurrence.signature));
  assert.throws(() => recoverEvidence(next.root,good,next.occurrence.signature));
  assert.throws(() => recoverEvidence(first.root,miss,first.occurrence.signature));
  assert.deepEqual(recoverEvidence(first.root,good,first.occurrence.signature),value);
  assert.equal(supervisorAllows(first.root),false);
  assert.equal(supervisorAllows(next.root),false);
});

test('recovery authenticates the frozen index, notice, mode and terminal pin before revealing a reference',t => {
  process.env.NODE_ENV = 'test';
  const {root,occurrence} = lab(t,'one-click');
  const pin = captureEvidence(root,input.token,occurrence);
  assert.throws(() => recoverEvidence(root,pin,'0'.repeat(64)));
  const path = join(root.dir,'notice.sqlite');
  const bytes = readFileSync(path);
  for (const field of [input.token,value.reference,value.deliveryId,'person@example.invalid']) {
    assert.equal(bytes.includes(field),false);
  }
  const db = new DatabaseSync(path);
  try {
    for (const [table,column] of [['evidence_index','ciphertext'],['evidence_index','tag'],
      ['evidence_index','nonce'],['evidence_notice','id'],['evidence_notice','signature'],['evidence_notice','observed_mode'],
      ['evidence_capture','mode'],['evidence_capture','tag'],['evidence_capture','nonce']]) {
      const original = db.prepare('SELECT '+column+' AS v FROM '+table).get().v;
      const update = db.prepare('UPDATE '+table+' SET '+column+'=?');
      update.run(typeof original === 'string' ? 'manual' : Buffer.alloc(original.length));
      assert.throws(() => recoverEvidence(root,pin,occurrence.signature));
      assert.equal(supervisorAllows(root),false);
      update.run(original);
      assert.deepEqual(recoverEvidence(root,pin,occurrence.signature),value);
    }
  } finally { db.close(); }
});

test('repeated requests share one historical reference but not a nonce or occurrence',t => {
  process.env.NODE_ENV = 'test';
  const {root,occurrence} = lab(t);
  const first = captureEvidence(root,input.token,occurrence);
  assert.throws(() => reserveEvidenceNotice(root,'one-click','0'.repeat(64)));
  const second = reserveEvidenceNotice(root,'one-click',first);
  // An earlier valid pin cannot attest an incomplete later notice.
  assert.throws(() => recoverEvidence(root,first,second.signature));
  const final = captureEvidence(root,input.token,second);
  assert.notEqual(final,first);
  assert.throws(() => recoverEvidence(root,first,second.signature));
  for (const seq of [1,2]) assert.deepEqual(recoverEvidence(root,final,second.signature,seq),value);
  assert.throws(() => recoverEvidence(root,final,second.signature,3));
  const db = new DatabaseSync(join(root.dir,'notice.sqlite'));
  try {
    assert.equal(db.prepare('SELECT count(DISTINCT nonce) AS n FROM evidence_capture').get().n,2);
    const rows = db.prepare('SELECT nonce,ciphertext,tag FROM evidence_capture ORDER BY seq').all();
    for (const i of [0,1]) {
      const {nonce,ciphertext,tag} = rows[1-i];
      db.prepare('UPDATE evidence_capture SET nonce=?,ciphertext=?,tag=? WHERE seq=?').run(nonce,ciphertext,tag,i+1);
    }
    assert.throws(() => recoverEvidence(root,final,second.signature,1));
    assert.throws(() => recoverEvidence(root,final,second.signature,2));
    assert.equal(supervisorAllows(root),false);
  } finally { db.close(); }
});

test('two uncaptured notices retain their modes and ordered captures reject truncation and swapping',t => {
  process.env.NODE_ENV = 'test';
  const {root,occurrence} = lab(t);
  const second = reserveEvidenceNotice(root,'one-click');
  assert.throws(() => captureEvidence(root,input.token,second));
  assert.throws(() => captureEvidence(root,input.token,{...occurrence,mode:'one-click'}));
  const firstPin = captureEvidence(root,input.token,occurrence);
  assert.throws(() => recoverEvidence(root,firstPin,second.signature));
  const final = captureEvidence(root,input.token,second);
  assert.deepEqual(recoverEvidence(root,final,second.signature,1,'manual'),value);
  assert.deepEqual(recoverEvidence(root,final,second.signature,2,'one-click'),value);
  assert.throws(() => recoverEvidence(root,final,second.signature,1,'one-click'));
  assert.throws(() => recoverEvidence(root,final,second.signature,2,'manual'));
  const db = new DatabaseSync(join(root.dir,'notice.sqlite'));
  try {
    const notices = db.prepare('SELECT * FROM evidence_notice ORDER BY seq').all();
    const insert = db.prepare('INSERT INTO evidence_notice VALUES(?,?,?,?)');
    db.exec('BEGIN; DELETE FROM evidence_notice');
    for (const [index,{id,signature,observed_mode}] of notices.toReversed().entries()) {
      insert.run(index+1,id,signature,observed_mode);
    }
    db.exec('COMMIT');
    assert.throws(() => recoverEvidence(root,final,second.signature,1));
    db.exec('BEGIN; DELETE FROM evidence_notice');
    for (const {seq,id,signature,observed_mode} of notices) insert.run(seq,id,signature,observed_mode);
    db.exec('COMMIT');
    assert.deepEqual(recoverEvidence(root,final,second.signature,1),value);
    db.exec('BEGIN; DELETE FROM evidence_capture WHERE seq=2; DELETE FROM evidence_notice WHERE seq=2; COMMIT');
    assert.throws(() => recoverEvidence(root,final,second.signature,1));
    assert.throws(() => recoverEvidence(root,firstPin,second.signature,1));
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
    assert.throws(() => reserveEvidenceNotice(root,'manual'));
    assert.equal(db.prepare('SELECT pending FROM veto').get().pending,0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM evidence_notice').get().n,0);
    assert.equal(supervisorAllows(root),false);
    assert.throws(() => recoverEvidence(root,'0'.repeat(64),'0'.repeat(64)));
  } finally { db.close(); }
});
}

for (const statement of ['UPDATE ON veto', 'INSERT ON evidence_notice']) {
  test('ignored write cannot count a second occurrence with the veto already pending: ' + statement, t => {
    process.env.NODE_ENV = 'test';
    const {root,occurrence} = lab(t);
    const pin = captureEvidence(root,input.token,occurrence);
    const db = new DatabaseSync(join(root.dir,'notice.sqlite'));
    try {
      const readNotices = () => db.prepare('SELECT * FROM evidence_notice ORDER BY seq').all();
      const original = readNotices();
      db.exec(`CREATE TRIGGER ignore_second BEFORE ${statement} BEGIN SELECT RAISE(IGNORE); END`);
      assert.throws(() => reserveEvidenceNotice(root,'one-click',pin));
      assert.equal(db.prepare('SELECT pending FROM veto').get().pending,1);
      assert.deepEqual(readNotices(),original);
      assert.equal(readFileSync(join(root.dir,'unavailable')).length,0);
      assert.equal(supervisorAllows(root),false);
      assert.throws(() => recoverEvidence(root,pin,occurrence.signature));
    } finally { db.close(); }
  });
}
