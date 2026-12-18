// Story 1.1.2 AC4. Offline, disposable, and strictly synthetic.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { publicId, signStatement } from './helpers/legacy-v0-admin-contract.mjs';
import { verifyInstalled } from './helpers/legacy-v0-first-generation-checkpoint.mjs';
import { authenticate, image } from './helpers/legacy-v0-first-generation-contract.mjs';
import { challenge, inventory, invoke, openController } from './helpers/legacy-v0-first-generation-controller.mjs';
import { custodyBody, probeBody, restored, restoreBody } from './helpers/legacy-v0-first-generation-restore.mjs';
import { readRevocation, verifyRevocation } from './helpers/legacy-v0-first-generation-revocation.mjs';
import { directory, prepare } from './helpers/legacy-v0-first-generation-review.mjs';

async function fixture(t) {
  const owner = generateKeyPairSync('ed25519');
  const { pins, key, reviewer, evidence, sign } = await prepare(t, owner);
  const authority = directory(t, 'posta-v0-first-restore-');
  const witness = directory(t, 'posta-v0-first-revocation-');
  const external = directory(t, 'posta-v0-first-revocation-');
  const clone = directory(t, 'posta-v0-first-clone-');
  const { authority:id } = invoke(authority, { action:'init', pins:[pins], witnessDirectory:basename(witness), externalDirectory:basename(external) });
  const lab = openController({ pins, key, reviewer, evidence, initial:sign(id), authority, clone });
  t.after(lab.close);
  const intent = lab.load();
  lab.observe(0, intent);
  assert.ok(lab.call('reserve', intent));
  const input = (await lab.build())();
  assert.ok(lab.call('bind', input));
  lab.observe(2, input);
  const source = join(clone, 'main.sqlite');
  const bytes = readFileSync(source);
  function authorize() {
    const dir = directory(t, 'posta-v0-first-clone-');
    const path = join(dir, 'main.sqlite');
    writeFileSync(path, bytes, { flag:'wx', mode:0o400, flush:true });
    const url = pathToFileURL(path);
    const file = image(url);
    const db = new DatabaseSync(path, { readOnly:true });
    const secret = Buffer.from(key);
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
      verifyInstalled(db, input, secret, () => {
        const stat = lstatSync(path, { bigint:true });
        return stat.isFile() && stat.nlink === 1n && String(stat.dev) === file[0] && String(stat.ino) === file[1];
      });
      assert.deepEqual(image(url), file);
    } finally { secret.fill(0); db.close(); }
    const writer = generateKeyPairSync('ed25519');
    const change = { target:basename(dir), file, signer:publicId(writer.publicKey) };
    const body = restoreBody(input, change);
    change.owner = signStatement(body, owner.privateKey);
    const approval = custodyBody(body, change.owner);
    change.custodian = reviewer.sign(approval).signature;
    const receipt = authenticate(pins.custodian, approval, change.custodian);
    const nonce = challenge();
    const signature = signStatement(probeBody(nonce, receipt), writer.privateKey);
    return { path, change, receipt, probe:{ action:'probe-write', writer:receipt, nonce, signature, change } };
  }
  const call = request => invoke(authority, { input, nonce:challenge(), ...request });
  const old = { action:'probe-write', writer:input.f };
  const database = () => new DatabaseSync(join(authority, 'record.sqlite'));
  function effects() {
    const db = database();
    try { return db.prepare('SELECT writer FROM effects').all().map(row => row.writer); }
    finally { db.close(); }
  }
  return { lab, input, authority, clone, witness, external, id, authorize, call, old, database, effects };
}

test('AC4 restore: both original roles must authorize the exact successor, including inode and signer', async t => {
  const { input, authority, clone, authorize, call, lab, effects } = await fixture(t);
  const { change, path } = authorize();
  const other = authorize();
  const inspect = () => [authority, clone].map(inventory);
  const before = inspect();
  for (const invalid of [undefined, { ...change, extra:true }, { ...change, owner:undefined },
    { ...change, custodian:other.change.custodian }, { ...change, signer:other.change.signer },
    { ...change, file:input.file }, { ...change, owner:input.ownerSignature }]) {
    assert.equal(call({ action:'replace', change:invalid }), null);
  }
  renameSync(path, path + '.original');
  symlinkSync(path + '.original', path);
  assert.equal(call({ action:'replace', change }), null);
  unlinkSync(path);
  writeFileSync(path, readFileSync(path + '.original'), { flag:'wx', mode:0o400 });
  assert.equal(call({ action:'replace', change }), null);
  renameSync(path + '.original', path);
  writeFileSync(path + '-wal', 'synthetic WAL', { flag:'wx' });
  assert.equal(call({ action:'replace', change }), null);
  assert.deepEqual(inspect(), before);
  lab.observe(2, input);
  assert.deepEqual(effects(), []);
});

test('AC4 restore: in-flight writer excludes replacement, lost commit reply fences old writers and replays', async t => {
  const { input, authority, clone, lab, id, authorize, call, old, database, effects } = await fixture(t);
  const { path, change, receipt, probe } = authorize();
  const other = authorize();
  const before = inventory(clone);
  const db = database();
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO effects(writer,nonce) VALUES(?,?)').run(input.f, challenge());
    assert.equal(call({ action:'replace', change }), null);
    db.exec('ROLLBACK');
  } finally { db.close(); }
  lab.observe(2, input);
  call({ action:'replace', change, crash:'after-commit' });
  const nonce = challenge();
  const reply = call({ action:'inspect-replacement', change, nonce });
  assert.equal(reply.revision, 3);
  authenticate(id, restored(nonce, input, receipt), reply.signature);
  assert.throws(() => authenticate(id, restored(challenge(), input, receipt), reply.signature));
  assert.equal(call({ action:'replace', change }), null);
  assert.equal(call({ action:'replace', change:other.change }), null);
  assert.equal(call({ action:'inspect-replacement', change:other.change }), null);
  assert.throws(() => lab.observe(2, input));
  await assert.rejects(lab.reopen(input));
  assert.equal(lab.call('bind', input), null);
  assert.equal(call(old), null);
  assert.equal(call({ ...old, change }), null);
  assert.equal(call({ ...probe, signature:other.probe.signature }), null);
  assert.deepEqual(effects(), []);
  renameSync(path, path + '.original');
  writeFileSync(path, readFileSync(path + '.original'), { flag:'wx', mode:0o400 });
  assert.equal(call({ action:'inspect-replacement', change }), null);
  assert.equal(call(probe), null);
  renameSync(path + '.original', path);
  const marker = join(authority, 'retired');
  renameSync(marker, marker + '.offline');
  assert.equal(call(probe), null);
  assert.equal(call(old), null);
  renameSync(marker + '.offline', marker);
  assert.deepEqual(call(probe), { recorded:true });
  assert.equal(call(probe), null);
  assert.equal(call(old), null);
  assert.deepEqual(effects(), [receipt]);
  assert.deepEqual(inventory(clone), before);

  // An old BOUND row restored on the very same registry inode cannot override
  // the surviving retirement marker, even if the effects table also regresses.
  const rollback = database();
  try {
    rollback.exec('BEGIN IMMEDIATE; DELETE FROM effects');
    assert.equal(rollback.prepare('UPDATE binding SET revision=2,f=? WHERE revision=3').run(input.f).changes, 1);
    rollback.exec('COMMIT');
  } finally { rollback.close(); }
  assert.throws(() => lab.observe(2, input));
  assert.equal(call(old), null);
  assert.equal(call(probe), null);
  assert.equal(call({ action:'replace', change }), null);
  assert.deepEqual(effects(), []);
});

test('AC4 restore: committed prior effect blocks handoff of a stale snapshot', async t => {
  const { authorize, call, old, input, lab, effects } = await fixture(t);
  const { change } = authorize();
  assert.deepEqual(call(old), { recorded:true });
  assert.equal(call({ action:'replace', change }), null);
  lab.observe(2, input);
  assert.deepEqual(effects(), [input.f]);
});

test('AC4 restore: interruption after retirement but before commit keeps both writers closed', async t => {
  const { authorize, call, old, input, lab, effects } = await fixture(t);
  const { change, probe } = authorize();
  call({ action:'replace', change, crash:'before-commit' });
  assert.throws(() => lab.observe(2, input));
  assert.equal(call({ action:'inspect-replacement', change }), null);
  assert.equal(call({ action:'replace', change }), null);
  assert.equal(call(old), null);
  assert.equal(call(probe), null);
  assert.deepEqual(effects(), []);
});

function witnessOf(authority, kind = 'revocation') {
  return JSON.parse(readFileSync(join(authority, 'pins'), 'utf8'))[kind];
}

function refuseBoth({ call, old, effects, input, lab }, { change, probe }) {
  assert.throws(() => lab.observe(2, input));
  assert.equal(lab.call('bind', input), null);
  assert.equal(call({ action:'inspect-replacement', change }), null);
  assert.equal(call({ action:'replace', change }), null);
  assert.equal(call(old), null);
  assert.equal(call(probe), null);
  assert.deepEqual(effects(), []);
}

test('AC4 revocation: new challenges and two receipts survive a joint authority rollback', async t => {
  const lab = await fixture(t);
  const { input, authority, call, witness, effects } = lab;
  const next = lab.authorize();
  const pin = witnessOf(authority);
  const before = challenge();
  const old = readRevocation(pin, before);
  const bound = ['2', input.t, input.f, '-'];
  verifyRevocation(pin, before, bound, old);
  assert.throws(() => verifyRevocation(pin, challenge(), bound, old));
  const path = join(authority, 'record.sqlite');
  const previous = readFileSync(path);
  const inode = lstatSync(path, { bigint:true }).ino;
  assert.equal(call({ action:'replace', change:next.change }).revision, 3);
  const current = ['3', input.t, input.f, next.receipt];
  const nonce = challenge();
  const reply = readRevocation(pin, nonce);
  verifyRevocation(pin, nonce, current, reply);
  assert.throws(() => verifyRevocation(pin, nonce, current, old));
  assert.throws(() => verifyRevocation(pin, nonce, bound, { ...reply, state:bound }));
  assert.deepEqual(call(next.probe), { recorded:true });
  assert.deepEqual(effects(), [next.receipt]);
  // Restore all changed authority files to their pre-handoff contents. Keep
  // the old registry inode and the same pins, so neither check can detect it.
  const independent = inventory(witness);
  writeFileSync(path, previous, { flush:true });
  unlinkSync(join(authority, 'retired'));
  assert.equal(lstatSync(path, { bigint:true }).ino, inode);
  assert.deepEqual(readFileSync(path), previous);
  refuseBoth(lab, next);
  const fresh = challenge();
  verifyRevocation(pin, fresh, current, readRevocation(pin, fresh));
  assert.deepEqual(inventory(witness), independent);
});

test('AC4 revocation: loss of the witness blocks both bindings without recreating its record', async t => {
  const lab = await fixture(t);
  const { authority, witness, call } = lab;
  const next = lab.authorize();
  const pin = witnessOf(authority);
  const path = join(witness, 'revocation.sqlite');
  const offline = path + '.offline';
  for (const revision of [2, 3]) {
    if (revision === 3) assert.equal(call({ action:'replace', change:next.change }).revision, 3);
    renameSync(path, offline);
    const before = inventory(witness);
    assert.throws(() => readRevocation(pin, challenge()));
    refuseBoth(lab, next);
    assert.deepEqual(inventory(witness), before);
    writeFileSync(path, readFileSync(offline), { flag:'wx', mode:0o600 });
    assert.throws(() => readRevocation(pin, challenge()));
    assert.equal(call(revision === 2 ? lab.old : next.probe), null);
    unlinkSync(path);
    renameSync(offline, path);
  }
  assert.equal(call({ action:'inspect-replacement', change:next.change }).revision, 3);
  assert.deepEqual(call(next.probe), { recorded:true });
});

test('AC4 revocation: loss after independent retirement and before the local marker requires reconciliation', async t => {
  const lab = await fixture(t);
  const { authority, input, call } = lab;
  const next = lab.authorize();
  const before = inventory(authority);
  call({ action:'replace', change:next.change, crash:'after-revocation' });
  assert.deepEqual(inventory(authority), before);
  const pin = witnessOf(authority);
  const nonce = challenge();
  verifyRevocation(pin, nonce, ['3', input.t, input.f, next.receipt], readRevocation(pin, nonce));
  refuseBoth(lab, next);
  assert.deepEqual(inventory(authority), before);
});

test('AC4 external witness: joint rollback of authority and local witness is refused when the external one is ahead', async t => {
  const lab = await fixture(t);
  const { input, authority, witness, external, effects } = lab;
  const { call } = lab;
  const next = lab.authorize();
  const local = witnessOf(authority);
  const remote = witnessOf(authority, 'external');
  assert.notEqual(local.witness, remote.witness);
  const bound = ['2', input.t, input.f, '-'];
  const current = ['3', input.t, input.f, next.receipt];
  const nonce = challenge();
  // Each kind signs under its own domain: a reply cannot cross witnesses.
  const stale = readRevocation(remote, nonce);
  verifyRevocation(remote, nonce, bound, stale);
  assert.throws(() => verifyRevocation({ ...remote, kind:'local' }, nonce, bound, stale));
  const localPath = join(witness, 'revocation.sqlite');
  const localBefore = readFileSync(localPath);
  const localInode = lstatSync(localPath, { bigint:true }).ino;
  const path = join(authority, 'record.sqlite');
  const previous = readFileSync(path);
  assert.equal(call({ action:'replace', change:next.change }).revision, 3);
  assert.deepEqual(call(next.probe), { recorded:true });
  const ahead = challenge();
  verifyRevocation(remote, ahead, current, readRevocation(remote, ahead));
  // Roll back everything on the authority side and the local witness, same inodes.
  writeFileSync(path, previous, { flush:true });
  unlinkSync(join(authority, 'retired'));
  writeFileSync(localPath, localBefore, { flush:true });
  assert.equal(lstatSync(localPath, { bigint:true }).ino, localInode);
  const check = challenge();
  verifyRevocation(local, check, bound, readRevocation(local, check));
  const kept = inventory(external);
  const rolled = inventory(authority);
  // Control: without the external witness the rolled-back pair is self-consistent.
  // With it, the old writer, the successor and a repeat handoff stay closed.
  refuseBoth(lab, next);
  assert.deepEqual(effects(), []);
  assert.deepEqual(inventory(external), kept);
  assert.deepEqual(inventory(authority), rolled);
});

test('AC4 external witness: loss of the external record blocks both bindings without recreating it', async t => {
  const lab = await fixture(t);
  const { authority, external, call } = lab;
  const next = lab.authorize();
  const pin = witnessOf(authority, 'external');
  const path = join(external, 'revocation.sqlite');
  const offline = path + '.offline';
  renameSync(path, offline);
  const before = inventory(external);
  assert.throws(() => readRevocation(pin, challenge()));
  refuseBoth(lab, next);
  assert.deepEqual(inventory(external), before);
  renameSync(offline, path);
  assert.equal(call({ action:'replace', change:next.change }).revision, 3);
});

test('AC4 external witness: crash between the external and the local advance keeps both writers closed without retry', async t => {
  const lab = await fixture(t);
  const { authority, witness, external, input, call, effects } = lab;
  const next = lab.authorize();
  const current = ['3', input.t, input.f, next.receipt];
  const bound = ['2', input.t, input.f, '-'];
  const localBefore = inventory(witness);
  const authorityBefore = inventory(authority);
  call({ action:'replace', change:next.change, crash:'between-witnesses' });
  const remote = witnessOf(authority, 'external');
  const local = witnessOf(authority);
  const one = challenge();
  verifyRevocation(remote, one, current, readRevocation(remote, one));
  const two = challenge();
  verifyRevocation(local, two, bound, readRevocation(local, two));
  const kept = inventory(external);
  refuseBoth(lab, next);
  assert.equal(call({ action:'replace', change:next.change }), null);
  assert.deepEqual(inventory(external), kept);
  assert.deepEqual(inventory(witness), localBefore);
  assert.deepEqual(inventory(authority), authorityBefore);
  assert.deepEqual(effects(), []);
});

test('AC4 external witness: mutation control consulting only the local witness accepts the rolled-back pair', async t => {
  const lab = await fixture(t);
  const { authority, witness, call } = lab;
  const next = lab.authorize();
  const localPath = join(witness, 'revocation.sqlite');
  const localBefore = readFileSync(localPath);
  const path = join(authority, 'record.sqlite');
  const previous = readFileSync(path);
  assert.equal(call({ action:'replace', change:next.change }).revision, 3);
  writeFileSync(path, previous, { flush:true });
  unlinkSync(join(authority, 'retired'));
  writeFileSync(localPath, localBefore, { flush:true });
  assert.equal(call({ action:'observe' }), null);
  assert.equal(call({ action:'observe', mutation:'local-only' }).revision, 2);
  assert.equal(call({ action:'observe' }), null);
  assert.equal(call(lab.old), null);
});
