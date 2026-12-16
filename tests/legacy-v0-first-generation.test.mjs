// Story 1.1.2 AC4. Only disposable synthetic files. Nothing is selected.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, openSync, lstatSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonical, publicId, requireProof, sha, signStatement } from './helpers/legacy-v0-admin-contract.mjs';
import { assemble, directory, reviewLab } from './helpers/legacy-v0-first-generation-review.mjs';
import { confirmPhase, sealClone, writePhase } from './helpers/legacy-v0-first-generation-local.mjs';
import { auditFirstGeneration } from './helpers/legacy-v0-first-generation-oracle.mjs';
import { installFixture, sourceBags, verifyInstalled } from './helpers/legacy-v0-first-generation-checkpoint.mjs';
import { authenticate, current, fileBody, image, intentBody, ownerBody, scope, verifyFile, verifyIntent } from './helpers/legacy-v0-first-generation-contract.mjs';

const worker = fileURLToPath(new URL('./helpers/legacy-v0-first-generation-worker.mjs', import.meta.url));
const challenge = () => randomBytes(32).toString('hex');

function invoke(cwd, data, candidateFd) {
  const child = spawnSync(process.execPath, ['--no-warnings', worker], {
    cwd, input: JSON.stringify(data), encoding: 'utf8', env: { TMPDIR: tmpdir() },
    stdio: candidateFd === undefined ? 'pipe' : ['pipe', 'pipe', 'pipe', candidateFd],
    timeout: 30_000, killSignal: 'SIGKILL',
  });
  assert.ifError(child.error);
  requireProof(child.stderr === '' && child.stdout.length <= 1024);
  if (data.crash) {
    requireProof(child.status === 42 && child.stdout === '');
    return null;
  }
  requireProof(child.status === 0);
  return JSON.parse(child.stdout);
}

function inventory(dir) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    const { dev, ino, mode, ctimeNs } = lstatSync(path, { bigint: true });
    return [name, dev, ino, mode, ctimeNs, sha(readFileSync(path))];
  });
}

class UncertainPhase extends Error {
  constructor(phase) {
    super(phase);
    this.name = 'UncertainPhase';
    this.state = 'UNKNOWN';
  }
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

async function controller(t, failures = {}) {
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
  const initial = sign(id);

  let latest = {revision:-1};
  let stopped;
  function call(action, packet, crash) {
    requireProof(held() && !stopped);
    return invoke(authority, { action, input: packet, nonce: challenge(), crash });
  }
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
  const records = new Map();
  const interrupted = [];
  function reconcile(phase) {
    interrupted.push(phase);
    const before = inventory(clone);
    assertExcluded();
    observe(phase === 'intent' ? 0 : 1, initial);
    // A clone cannot be adopted on the strength of its contents alone.
    // Even an absent path is ambiguous once clone creation was attempted.
    const missingIdentity = phase === 'main.sqlite' && !records.has('created');
    const sidecar = readdirSync(clone).some(name => name.startsWith('main.sqlite-'));
    const ready = [...records].every(([name, digest]) => confirmPhase(clone, name, digest, 0o400));
    if (!ready || missingIdentity || sidecar) {
      stopped = before;
      throw new UncertainPhase(phase);
    }
    assert.deepEqual(inventory(clone), before);
  }

  function persist(phase, value) {
    const bytes = phase === 'main.sqlite' ? value : Buffer.from(JSON.stringify(value));
    const digest = sha(bytes);
    const crash = failures[phase];
    if (phase !== 'main.sqlite') records.set(phase, digest);
    if (crash) {
      if (phase === 'main.sqlite') {
        // Keep the synchronous control pipe small. Transfer only an open
        // read-only handle to the same verified synthetic candidate.
        const fd = openSync(evidence.candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          invoke(clone, { action: 'interrupt-write', phase, digest, size: bytes.length, crash }, fd);
        } finally { closeSync(fd); }
      } else {
        invoke(clone, { action: 'interrupt-write', phase, body: bytes.toString('base64'), crash });
      }
      // Independent fault check: prove the process exited at the intended write.
      const target = join(clone, phase);
      if (crash === 'before') assert.equal(lstatSync(target, { throwIfNoEntry: false }), undefined);
      else {
        const expected = crash === 'partial' ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes;
        assert.equal(sha(readFileSync(target)), sha(expected));
      }
      reconcile(phase);
    } else writePhase(clone, phase, bytes);
    return () => {
      const saved = readFileSync(join(clone, phase));
      requireProof(sha(saved) === digest);
      return JSON.parse(saved);
    };
  }
  let readIntent;
  function load() {
    requireProof(!stopped);
    readIntent ??= persist('intent', initial);
    return readIntent();
  }

  function verifyCommit(packet, fence) {
    const recovered = new DatabaseSync(path, { readOnly: true });
    const copy = Buffer.from(key);
    try {
      recovered.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
      packet.genesis = {...recovered.prepare('SELECT position,version,commitment,snapshot FROM posta_freshness_head WHERE singleton=1').get()};
      verifyInstalled(recovered,packet,copy,fence);
    } finally { copy.fill(0); recovered.close(); }
  }

  async function build(interrupt=false) {
    const packet = load();
    verifyIntent(packet, pins);
    observe(1, packet);
    requireProof(await evidence.observe() === pins.observed);
    const bytes = readFileSync(evidence.candidate);
    requireProof(sha(bytes) === packet.candidate);
    persist('creating',[packet.t,packet.candidate]);
    persist('main.sqlite', bytes);
    const { dev, ino } = lstatSync(path, { bigint: true });
    const created=persist('created', [packet.t, String(dev), String(ino)]);
    const fence = () => {
      const now = lstatSync(path, { bigint: true });
      return held() && now.isFile() && now.nlink === 1n && now.dev === dev && now.ino === ino;
    };
    requireProof(fence() && confirmPhase(clone,'main.sqlite',packet.candidate,0o600));
    const copy = Buffer.from(key);
    try {
      if (interrupt || failures.commit) {
        const source=new DatabaseSync(path,{readOnly:true});
        try { packet.bags=sourceBags(source,packet,copy,fence); } finally { source.close(); }
        const proof=observe(1,packet);
        invoke(clone,{action:'interrupt-commit',input:packet,pins,...proof,secret:key.toString('hex'),
          created:created(),crash:failures.commit ?? 'after-commit'});
        reconcile('commit');
        requireProof(fence() && await evidence.observe()===pins.observed);
        verifyCommit(packet, fence);
      } else {
        const db = new DatabaseSync(path);
        try { Object.assign(packet, await installFixture(db, packet, copy, fence)); }
        finally { db.close(); }
      }
    } finally { copy.fill(0); }
    requireProof(fence() && await evidence.observe()===pins.observed);
    observe(1, packet);
    if (failures.seal) {
      const digest = sha(readFileSync(path));
      invoke(clone, {action:'interrupt-seal', dev:String(dev), ino:String(ino), digest, crash:failures.seal});
      assert.equal(lstatSync(path).mode & 0o777, failures.seal === 'before' ? 0o600 : 0o400);
      reconcile('seal');
      requireProof(fence() && sha(readFileSync(path)) === digest);
      verifyCommit(packet, fence);
      if ((lstatSync(path).mode & 0o777) === 0o600) sealClone(clone);
      requireProof(confirmPhase(clone, 'main.sqlite', digest, 0o400));
    } else sealClone(clone);
    packet.file = image(file);
    const receipt = reviewer.sign(fileBody(packet));
    packet.fileSignature = receipt.signature;
    packet.f = authenticate(pins.custodian, receipt.body, receipt.signature);
    verifyFile(packet, pins);
    const read = persist('sealed', packet);
    const saved = read();
    verifyFile(saved,pins);
    requireProof(fence() && canonical(image(file)) === canonical(saved.file));
    return read;
  }

  async function reopen(packet) {
    requireProof(!stopped);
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
  async function assertStopped(revision) {
    assertExcluded();
    observe(revision, initial);
    assert.throws(load);
    assert.throws(() => call('reserve', initial));
    assert.throws(() => call('bind', initial));
    await assert.rejects(build());
    await assert.rejects(reopen(initial));
    assert.deepEqual(inventory(clone), stopped);
    assert.ok(await evidence.observe() === pins.observed);
  }
  return { load, build, call, observe, reopen, pins, clone, authority, interrupted, assertStopped, checkCorruption:packet=>checkCorruption(t,path,packet,key) };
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
