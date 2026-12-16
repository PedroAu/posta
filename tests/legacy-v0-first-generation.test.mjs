// Story 1.1.2 AC4. Only disposable synthetic files. Nothing is selected.
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { publicId, requireProof, sha, signStatement } from './helpers/legacy-v0-admin-contract.mjs';
import { assemble, directory, reviewLab } from './helpers/legacy-v0-first-generation-review.mjs';
import { verifyInstalled } from './helpers/legacy-v0-first-generation-checkpoint.mjs';
import { authenticate, current, intentBody, ownerBody, scope, verifyIntent } from './helpers/legacy-v0-first-generation-contract.mjs';
import { challenge, inventory, invoke, openController, worker } from './helpers/legacy-v0-first-generation-controller.mjs';

async function prepare(t, owner) {
  const reviewer = await reviewLab(t);
  const evidence = await assemble(t, reviewer);
  const { request } = evidence;
  await reviewer.record(request);
  const review = await reviewer.lookup(request);
  const pins = { ...reviewer.pins, owner: publicId(owner.publicKey), observed: await evidence.observe() };
  const key = randomBytes(32);
  t.after(() => key.fill(0));
  const input = { request, review, candidate: sha(readFileSync(evidence.candidate)),
    identity: [...scope, randomUUID(), randomUUID(), 'lab-v0-1'], keyHash: sha(key) };
  function sign(authority) {
    pins.authority = authority;
    input.ownerSignature = signStatement(ownerBody(input, pins), owner.privateKey);
    const intent = reviewer.sign(intentBody(input, pins));
    input.intentSignature = intent.signature;
    input.t = authenticate(pins.custodian, intent.body, intent.signature);
    verifyIntent(input, pins);
    return input;
  }
  return { pins, key, reviewer, evidence, sign };
}

// Corrupt independent test copies only. Exercise the *inner* verification
// without depending on the external file digest or inode mismatch to refuse.
function checkCorruption(t,original,packet,key) {
  const cases=[
    ['contacts',"UPDATE contacts SET name=name||'!'"],
    ['schema_migrations',"UPDATE schema_migrations SET checksum=lower(hex(randomblob(32))) WHERE id='0018'"],
    ['posta_main_v2_tree_roots',"UPDATE posta_main_v2_tree_roots SET hash=lower(hex(randomblob(32)))"],
    ['posta_main_v2_index_roots',"UPDATE posta_main_v2_index_roots SET namespace=namespace||'!'"],
    ['posta_freshness_head',"UPDATE posta_freshness_head SET version='2'"],
    ['posta_freshness_log',`INSERT INTO posta_freshness_log VALUES('1','2','unexpected','http','old','new','changed')`],
  ];
  for(const [table,sql] of cases){
    const copy=join(directory(t,'posta-v0-negative-'),'damaged.sqlite');
    writeFileSync(copy,readFileSync(original),{flag:'wx',mode:0o600});
    const db=new DatabaseSync(copy);
    const {dev,ino}=lstatSync(copy,{bigint:true});
    const intact=()=>{
      const stat=lstatSync(copy,{bigint:true});
      return stat.dev===dev && stat.ino===ino && stat.nlink===1n;
    };
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
      verifyInstalled(db,packet,key,intact);
      db.exec('BEGIN IMMEDIATE');
      // Simulate a changed row with the original trigger catalogue intact.
      const name='posta_v2_capture_update_'+table;
      const trigger=db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name);
      if(trigger)db.exec('DROP TRIGGER '+name);
      assert.ok(db.prepare(sql).run().changes>0,table);
      if(trigger)db.exec(trigger.sql);
      db.exec('COMMIT');
      assert.ok(intact());
      assert.throws(()=>verifyInstalled(db,packet,key,intact),table);
    } finally {db.close();}
  }
}

async function controller(t, failures = {}) {
  const { pins, key, reviewer, evidence, sign } = await prepare(t, generateKeyPairSync('ed25519'));
  const authority = directory(t, 'posta-v0-first-authority-');
  const clone = directory(t, 'posta-v0-first-clone-');
  const { authority: id } = invoke(authority, { action: 'init', pins: [pins] });
  const lab = openController({ pins, key, reviewer, evidence, initial: sign(id), authority, clone, failures });
  t.after(lab.close);
  return { ...lab, pins, clone, authority, checkCorruption: packet => checkCorruption(t,join(clone,'main.sqlite'),packet,key) };
}

test('AC4: reject invalid owner, reconcile lost replies and project the exact sealed 0018 in a fresh process', async t => {
  const lab = await controller(t);
  const input = lab.load();
  lab.observe(0, input);
  const invalid = { ...input, ownerSignature: input.intentSignature };
  assert.throws(() => verifyIntent(invalid, lab.pins));
  assert.equal(lab.call('reserve', invalid), null);
  assert.equal(lab.call('reserve', { ...input, ownerSignature: undefined }), null);
  assert.equal(lab.call('reserve', { ...input, candidate: challenge() }), null);
  assert.equal(lab.call('reserve', { ...input, identity: [...input.identity.slice(0, 5), 'other'] }), null);
  lab.observe(0, input);
  lab.call('reserve', input, 'before-commit');
  lab.observe(0, input);
  lab.call('reserve', input, 'after-commit');
  lab.observe(1, lab.load());
  const read = await lab.build();
  const packet = read();
  assert.equal(lab.call('bind', { ...packet, fileSignature: packet.ownerSignature }), null);
  lab.call('bind', packet, 'before-commit');
  lab.observe(1, read());
  lab.call('bind', read(), 'after-commit');
  const proof = lab.observe(2, read());
  assert.throws(() => authenticate(lab.pins.authority, current(challenge(), 2, packet.t, packet.f), proof.signature));
  assert.deepEqual(await lab.reopen(read()), {
    result: 'synthetic_projection_0019', state: 'UNKNOWN', receiptCount: 0, candidateOnly: true, authorityVerified: false,
    activationPermitted: false, migrationSourceEligible: false, selection: false, ack: false, send: false,
  });
  assert.equal(invoke(lab.clone,{action:'reopen',input:packet,pins:lab.pins,...lab.observe(2,packet),secret:challenge()}),null);
  await assert.rejects(lab.reopen({ ...packet, ownerSignature: packet.fileSignature }));
  // Even a fresh, correctly signed observation must not replace an already
  // witnessed binding or roll it back. Keep the same inode and signing key.
  const registry=new DatabaseSync(join(lab.authority,'record.sqlite'));
  try {
    const set=registry.prepare('UPDATE binding SET revision=?,t=?,f=?');
    const other=challenge();
    set.run(2,packet.t,other);
    assert.throws(()=>lab.observe(2,{...packet,f:other}));
    set.run(2,other,packet.f);
    assert.throws(()=>lab.observe(2,{...packet,t:other}));
    set.run(1,packet.t,'-');
    assert.throws(()=>lab.observe(1,packet));
    set.run(2,packet.t,packet.f);
    lab.observe(2,packet);
  } finally { registry.close(); }
  const path = join(lab.clone, 'main.sqlite');
  renameSync(path, path + '.offline');
  writeFileSync(path, readFileSync(path + '.offline'), { flag: 'wx', mode: 0o400 });
  await assert.rejects(lab.reopen(read()));
  renameSync(join(lab.authority, 'record.sqlite'), join(lab.authority, 'unavailable'));
  assert.throws(() => lab.observe(2, read()));
  await assert.rejects(lab.reopen(read()));
});

test('AC4: recover the committed clone on the original inode without another installation',async t=>{
  const lab=await controller(t);
  const packet=lab.load();
  lab.observe(0,packet);
  assert.ok(lab.call('reserve',packet));
  const read=await lab.build(true);
  const file=read().file;
  lab.checkCorruption(read());
  assert.deepEqual(JSON.parse(readFileSync(join(lab.clone,'created'),'utf8')),[packet.t,file[0],file[1]]);
  await assert.rejects(lab.build(true),{code:'EEXIST'});
  // A valid local head without a bound external observation cannot be used.
  await assert.rejects(lab.reopen(read()));
  assert.ok(lab.call('bind',read()));
  assert.equal((await lab.reopen(read())).activationPermitted,false);
  // File rollback under the same inode must be detected even with a fresh
  // signature on the authority response.
  const path=join(lab.clone,'main.sqlite');
  const before=lstatSync(path,{bigint:true});
  chmodSync(path,0o600);
  const db=new DatabaseSync(path);
  try {db.exec("UPDATE posta_freshness_head SET version='0'");} finally {db.close();}
  chmodSync(path,0o400);
  assert.equal(lstatSync(path,{bigint:true}).ino,before.ino);
  await assert.rejects(lab.reopen(read()));
});

async function contend(cwd, input) {
  const nonce = challenge();
  const child = spawn(process.execPath, ['--no-warnings', worker], { cwd, env: { TMPDIR: tmpdir() } });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
    child.stdin.end(JSON.stringify({ action: 'reserve', nonce, input }));
  });
  requireProof(status === 0 && !stderr && stdout.length <= 1024);
  return { nonce, reply: JSON.parse(stdout) };
}

test('AC4: concurrent valid reviews in different slots contend for one installation, tenant and store', async t => {
  const owner = generateKeyPairSync('ed25519');
  const cases = await Promise.all([prepare(t, owner), prepare(t, owner)]);
  assert.notEqual(cases[0].pins.slot, cases[1].pins.slot);
  const dir = directory(t, 'posta-v0-first-authority-');
  const { authority } = invoke(dir, { action: 'init', pins: cases.map(c => c.pins) });
  const packets = cases.map(c => c.sign(authority));
  const results = await Promise.all(packets.map(packet => contend(dir, packet)));
  const winners = results.map(({ reply }, i) => reply ? i : -1).filter(i => i !== -1);
  assert.equal(winners.length, 1);
  const i = winners[0];
  const { nonce, reply } = results[i];
  authenticate(authority, current(nonce, 1, packets[i].t, '-'), reply.signature);
  const repeated = await contend(dir, packets[i]);
  authenticate(authority, current(repeated.nonce, 1, packets[i].t, '-'), repeated.reply.signature);
  assert.equal((await contend(dir, packets[1 - i])).reply, null);
});

// The authority and exclusive controller survive each local process exit.
// One attempt per scenario. Reconfirm complete writes, never replay a write.
for (const boundary of ['before','written','file-synced','dir-synced']) {
  const failures = boundary === 'before' ? { seal: boundary }
    : { intent: boundary, creating: boundary, created: boundary, seal: boundary, sealed: boundary };
  test(`AC4: reconcile ${boundary} at ${Object.keys(failures).join('/')} and bind the same inode`, async t => {
    const lab = await controller(t, failures);
    const packet = lab.load();
    assert.ok(lab.call('reserve', packet));
    const read = await lab.build();
    assert.deepEqual(lab.interrupted, Object.keys(failures));
    const before = inventory(lab.clone);
    const saved = read();
    assert.deepEqual(JSON.parse(readFileSync(join(lab.clone, 'created'))), [packet.t, ...saved.file.slice(0,2)]);
    assert.ok(lab.call('bind', saved));
    lab.observe(2, saved);
    assert.equal((await lab.reopen(read())).activationPermitted, false);
    assert.deepEqual(inventory(lab.clone), before);
  });
}

for (const [phase, crashes] of [
  ['intent', ['before','partial']],
  ['creating', ['before','partial']],
  ['main.sqlite', ['before','partial','written','file-synced','dir-synced']],
  ['created', ['before','partial']],
  ['commit', ['before-commit']],
  ['sealed', ['before','partial']],
]) {
  for (const crash of crashes) {
    test(`AC4: stop UNKNOWN without overwriting after ${phase} / ${crash}`, async t => {
      const lab = await controller(t, { [phase]: crash });
      await assert.rejects(async () => {
        const input = lab.load();
        assert.ok(lab.call('reserve', input));
        await lab.build();
      }, { name:'UncertainPhase', state:'UNKNOWN', message:phase });
      assert.deepEqual(lab.interrupted, [phase]);
      await lab.assertStopped(phase === 'intent' ? 0 : 1);
    });
  }
}

// Keep only the independent custody service alive. The actual lock holder,
// local phase map and last verified authority response die with the child.
async function interruptController(t, boundary) {
  const { pins, key, reviewer, evidence, sign } = await prepare(t, generateKeyPairSync('ed25519'));
  const authority = directory(t, 'posta-v0-first-authority-');
  const clone = directory(t, 'posta-v0-first-clone-');
  const { authority: id } = invoke(authority, { action: 'init', pins: [pins] });
  const initial = sign(id);
  const lock = join(clone, 'controller.lock');
  let checkpoint, expected;
  async function launch(mode, overrides = {}) {
    const child = fork(fileURLToPath(new URL('./helpers/legacy-v0-first-generation-restart.mjs', import.meta.url)), [], {
      cwd: clone, env: { TMPDIR: tmpdir() }, execArgv: ['--no-warnings'], serialization: 'advanced',
      silent: true, timeout: 30_000, killSignal: 'SIGKILL',
    });
    let output = false, stopped = false, result, failure;
    child.stdout.on('data', () => { output = true; });
    child.stderr.on('data', () => { output = true; });
    const closed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    child.on('message', async ({ action, payload }) => {
      try {
        if (action === 'result') { result = payload; return; }
        if (action === 'observe') { child.send(await evidence.observe()); return; }
        if (action === 'sign') {
          const body = JSON.parse(payload);
          requireProof(body[0] === 'POSTA_TEST_V0_FILE_V1' && body[7] === initial.t);
          child.send(reviewer.sign(payload));
          return;
        }
        requireProof(action === 'save' || action === 'lost-reply');
        if (action === 'save') {
          checkpoint = payload;
          expected = sha(JSON.stringify(checkpoint));
        }
        if (mode === 'start' && (action === 'save' ? payload.phase : action) === boundary) {
          // Prove the killed process held exclusion, not merely a local writer.
          const contender = new DatabaseSync(lock);
          try {
            contender.exec('PRAGMA busy_timeout=0');
            assert.throws(() => contender.exec('BEGIN EXCLUSIVE'), { errcode: 5 });
          } finally { contender.close(); }
          stopped = child.kill('SIGKILL');
        } else child.send(true);
      } catch (error) { failure = error; child.kill('SIGKILL'); }
    });
    child.send({ mode, key, pins, authority, source: dirname(evidence.candidate),
      ...(mode === 'start' ? { initial, lostReply: boundary === 'lost-reply' } : { checkpoint, expected }),
      ...overrides });
    const exit = await closed;
    if (failure) throw failure;
    assert.equal(output, false);
    if (mode === 'start') {
      assert.ok(stopped, boundary);
      assert.deepEqual(exit, { code: null, signal: 'SIGKILL' });
      assert.equal(result, undefined);
    } else {
      assert.deepEqual(exit, { code: 0, signal: null });
      assert.ok(result);
      return result;
    }
  }
  await launch('start');
  assert.equal(await evidence.observe(), pins.observed);
  return { clone, authority, lock, checkpoint, recover: overrides => launch('recover', overrides) };
}

for (const phase of ['committed', 'sealed', 'lost-reply', 'bound']) {
  test(`AC4: replace killed controller after ${phase} and reconcile the original reservation`, async t => {
    const lab = await interruptController(t, phase);
    const before = inventory(lab.clone);
    const { boundHere, report } = await lab.recover();
    assert.equal(boundHere, phase === 'committed' || phase === 'sealed');
    assert.deepEqual(report, {
      result: 'synthetic_projection_0019', state: 'UNKNOWN', receiptCount: 0, candidateOnly: true,
      authorityVerified: false, activationPermitted: false, migrationSourceEligible: false,
      selection: false, ack: false, send: false,
    });
    const after = inventory(lab.clone);
    if (phase === 'committed') {
      const original = before.find(([name]) => name === 'main.sqlite');
      const final = after.find(([name]) => name === 'main.sqlite');
      assert.deepEqual(final.slice(1,3), original.slice(1,3));
      assert.equal(final[5], original[5]);
      assert.equal(final[3] & 0o777n, 0o400n);
    } else assert.deepEqual(after, before);
  });
}

test('AC4: killed controller cannot resume without independent custody, original lock and authority', async t => {
  const lab = await interruptController(t, 'sealed');
  async function refuse(overrides) {
    const before = inventory(lab.clone);
    const registry = inventory(lab.authority);
    assert.deepEqual(await lab.recover(overrides), { state: 'UNKNOWN', selection: false, ack: false, send: false });
    assert.deepEqual(inventory(lab.clone), before);
    assert.deepEqual(inventory(lab.authority), registry);
  }
  await refuse({ checkpoint: undefined });
  await refuse({ expected: undefined });
  await refuse({ pins: undefined });
  await refuse({ checkpoint: { ...lab.checkpoint, records: [] } });
  await refuse({ key: undefined });
  await refuse({ key: randomBytes(32) });
  const other = new DatabaseSync(lab.lock);
  try {
    other.exec('BEGIN EXCLUSIVE');
    await refuse();
  } finally { other.close(); }
  const offline = directory(t, 'posta-v0-first-offline-');
  for (const path of [lab.lock, join(lab.authority, 'record.sqlite'), join(lab.clone, 'sealed'), join(lab.clone, 'main.sqlite')]) {
    const original = join(offline, 'original');
    renameSync(path, original);
    await refuse();
    const mode = lstatSync(original).mode & 0o777;
    const bytes = readFileSync(original);
    writeFileSync(path, path.endsWith('sealed') ? bytes.subarray(0, 100) : bytes, { flag: 'wx', mode });
    await refuse();
    renameSync(original, path);
  }
  // Prove these refusals came from the individual changes, not a dead fixture.
  assert.equal((await lab.recover()).boundHere, true);
});

test('AC4: fresh RESERVED signature after killed controller saw BOUND cannot authorize a second binding', async t => {
  const lab = await interruptController(t, 'bound');
  const db = new DatabaseSync(join(lab.authority, 'record.sqlite'));
  try { assert.equal(db.prepare("UPDATE binding SET revision=1,f='-' WHERE revision=2").run().changes, 1); }
  finally { db.close(); }
  const before = inventory(lab.clone);
  const registry = inventory(lab.authority);
  assert.deepEqual(await lab.recover(), { state: 'UNKNOWN', selection: false, ack: false, send: false });
  assert.deepEqual(inventory(lab.clone), before);
  assert.deepEqual(inventory(lab.authority), registry);
});
