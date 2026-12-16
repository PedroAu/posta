// Story 1.1.2 AC4. Only disposable synthetic files. Nothing is selected.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonical, publicId, requireProof, sha, signStatement } from './helpers/legacy-v0-admin-contract.mjs';
import { assemble, directory, reviewLab } from './helpers/legacy-v0-first-generation-review.mjs';
import { auditFirstGeneration } from './helpers/legacy-v0-first-generation-oracle.mjs';
import { installFixture, sourceBags, verifyInstalled } from './helpers/legacy-v0-first-generation-checkpoint.mjs';
import { authenticate, current, fileBody, image, intentBody, ownerBody, scope, verifyFile, verifyIntent } from './helpers/legacy-v0-first-generation-contract.mjs';

const worker = fileURLToPath(new URL('./helpers/legacy-v0-first-generation-worker.mjs', import.meta.url));
const challenge = () => randomBytes(32).toString('hex');

function invoke(cwd, data) {
  const child = spawnSync(process.execPath, ['--no-warnings', worker], {
    cwd, input: JSON.stringify(data), encoding: 'utf8', env: { TMPDIR: tmpdir() },
  });
  requireProof(child.stderr === '' && child.stdout.length <= 1024);
  if (data.crash) {
    requireProof(child.status === 42 && child.stdout === '');
    return null;
  }
  requireProof(child.status === 0);
  return JSON.parse(child.stdout);
}

function persist(dir, phase, value) {
  const path = join(dir, phase);
  const body = JSON.stringify(value);
  writeFileSync(path, body, { flag: 'wx', mode: 0o400, flush: true });
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  return () => {
    const bytes = readFileSync(path, 'utf8');
    requireProof(bytes === body);
    return JSON.parse(bytes);
  };
}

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

async function controller(t) {
  const { pins, key, reviewer, evidence, sign } = await prepare(t, generateKeyPairSync('ed25519'));
  const authority = directory(t, 'posta-v0-first-authority-');
  const clone = directory(t, 'posta-v0-first-clone-');
  const { authority: id } = invoke(authority, { action: 'init', pins: [pins] });
  // Cooperative laboratory exclusion, held by the surviving controller. The
  // same fixed database is used across local writer failure and recovery.
  const lockPath=join(clone,'controller.lock');
  const lock=new DatabaseSync(lockPath);
  lock.exec('CREATE TABLE guard(id INTEGER PRIMARY KEY); BEGIN EXCLUSIVE');
  t.after(()=>lock.close());
  const pinned=lstatSync(lockPath,{bigint:true});
  const held=()=>{
    const now=lstatSync(lockPath,{bigint:true});
    return lock.isTransaction && now.isFile() && now.nlink===1n && now.dev===pinned.dev && now.ino===pinned.ino;
  };
  const assertExcluded=()=>{
    requireProof(held());
    const contender=new DatabaseSync(lockPath);
    try {
      contender.exec('PRAGMA busy_timeout=0');
      assert.throws(()=>contender.exec('BEGIN EXCLUSIVE'),{errcode:5});
    } finally {contender.close();}
  };
  assertExcluded();
  const load = persist(clone, 'intent', sign(id));

  let latest = {revision:-1};
  const call = (action, packet, crash) => invoke(authority, { action, input: packet, nonce: challenge(), crash });
  function observe(revision, packet) {
    requireProof(held());
    const nonce = challenge();
    const { signature } = invoke(authority, { action: 'observe', nonce });
    const intent = revision ? packet.t : '-';
    const file = revision === 2 ? packet.f : '-';
    authenticate(pins.authority, current(nonce, revision, intent, file), signature);
    requireProof(revision >= latest.revision && (latest.revision < 1 || latest.intent === intent) &&
      (latest.revision < 2 || latest.file === file));
    latest = {revision,intent,file};
    return { nonce, signature };
  }

  const path = join(clone, 'main.sqlite');
  const file = pathToFileURL(path);
  async function build(interrupt=false) {
    const packet = load();
    verifyIntent(packet, pins);
    observe(1, packet);
    requireProof(await evidence.observe() === pins.observed);
    const bytes = readFileSync(evidence.candidate);
    requireProof(sha(bytes) === packet.candidate);
    persist(clone,'creating',[packet.t,packet.candidate]);
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true });
    const { dev, ino } = lstatSync(path, { bigint: true });
    const created=persist(clone, 'created', [packet.t, String(dev), String(ino)]);
    const fence = () => {
      const now = lstatSync(path, { bigint: true });
      return held() && now.isFile() && now.nlink === 1n && now.dev === dev && now.ino === ino;
    };
    const copy = Buffer.from(key);
    try {
      if (interrupt) {
        const source=new DatabaseSync(path,{readOnly:true});
        try { packet.bags=sourceBags(source,packet,copy,fence); } finally { source.close(); }
        const proof=observe(1,packet);
        invoke(clone,{action:'interrupt-after-commit',input:packet,pins,...proof,secret:key.toString('hex'),
          created:created(),crash:'after-commit'});
        assertExcluded();
        observe(1,load());
        requireProof(fence() && await evidence.observe()===pins.observed);
        const recovered=new DatabaseSync(path,{readOnly:true});
        try {
          recovered.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
          packet.genesis={...recovered.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head WHERE singleton=1').get()};
          verifyInstalled(recovered,packet,copy,fence);
        } finally { recovered.close(); }
      } else {
        const db = new DatabaseSync(path);
        try { Object.assign(packet, await installFixture(db, packet, copy, fence)); }
        finally { db.close(); }
      }
    } finally { copy.fill(0); }
    requireProof(fence() && await evidence.observe()===pins.observed);
    observe(1, packet);
    chmodSync(path, 0o400);
    packet.file = image(file);
    const receipt = reviewer.sign(fileBody(packet));
    packet.fileSignature = receipt.signature;
    packet.f = authenticate(pins.custodian, receipt.body, receipt.signature);
    verifyFile(packet, pins);
    return persist(clone, 'sealed', packet);
  }

  async function reopen(packet) {
    verifyFile(packet, pins);
    const proof = observe(2, packet);
    requireProof(await evidence.observe() === pins.observed && canonical(image(file)) === canonical(packet.file));
    auditFirstGeneration({packet,pins,key,path,proof});
    const report = invoke(clone, { action: 'reopen', input: packet, pins, ...proof, secret: key.toString('hex') });
    requireProof(report?.result === 'synthetic_projection_0019');
    observe(2, packet);
    requireProof(await evidence.observe() === pins.observed && canonical(image(file)) === canonical(packet.file));
    return report;
  }
  return { load, build, call, observe, reopen, pins, clone, authority, checkCorruption:packet=>checkCorruption(t,path,packet,key) };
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
