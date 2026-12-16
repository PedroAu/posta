// Synthetic AC4 controller shared by the writer and controller crash tests.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, openSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonical, requireProof, sha } from './legacy-v0-admin-contract.mjs';
import { confirmPhase, sealClone, writePhase } from './legacy-v0-first-generation-local.mjs';
import { auditFirstGeneration } from './legacy-v0-first-generation-oracle.mjs';
import { installFixture, sourceBags, verifyInstalled } from './legacy-v0-first-generation-checkpoint.mjs';
import { authenticate, current, fileBody, image, verifyFile, verifyIntent } from './legacy-v0-first-generation-contract.mjs';

export const worker = fileURLToPath(new URL('./legacy-v0-first-generation-worker.mjs', import.meta.url));
export const challenge = () => randomBytes(32).toString('hex');

export function invoke(cwd, data, candidateFd) {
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

export function inventory(dir) {
  return readdirSync(dir).sort().map(name => {
    const path = join(dir, name);
    const { dev, ino, mode, ctimeNs, size } = lstatSync(path, { bigint: true });
    // Closing a second descriptor for this inode can release the process's
    // SQLite advisory lock on POSIX. Inspect the lock by metadata only.
    return [name, dev, ino, mode, ctimeNs, name === 'controller.lock' ? size : sha(readFileSync(path))];
  });
}

class UncertainPhase extends Error {
  constructor(phase) {
    super(phase);
    this.name = 'UncertainPhase';
    this.state = 'UNKNOWN';
  }
}

function identity(path) {
  const stat = lstatSync(path, { bigint: true });
  requireProof(stat.isFile() && stat.nlink === 1n);
  return [String(stat.dev), String(stat.ino)];
}

export function openController({ pins, key, reviewer, evidence, initial, authority, clone, failures = {},
  recovering = false, checkpoint, save }) {
  // Cooperative laboratory exclusion. Reacquire only on the original lock.
  const lockPath=join(clone,'controller.lock');
  if (recovering) {
    requireProof(checkpoint && canonical(checkpoint.lock) === canonical(identity(lockPath)) &&
      canonical(checkpoint.registry) === canonical(identity(join(authority, 'record.sqlite'))));
  }
  const lock=new DatabaseSync(lockPath);
  try {
    if (!recovering) lock.exec('CREATE TABLE guard(id INTEGER PRIMARY KEY)');
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch (error) { lock.close(); throw error; }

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

  let latest = {revision:-1};
  let stopped;
  function call(action, packet, crash) {
    requireProof(held() && !stopped);
    return invoke(authority, { action, input: packet, nonce: challenge(), crash });
  }
  function observe(revision, packet) {
    requireProof(held());
    const nonce = challenge();
    const reply = invoke(authority, { action: 'observe', nonce });
    const { signature } = reply;
    revision ??= reply.revision; // A lost bind reply permits either RESERVED or BOUND.
    const intent = revision ? packet.t : '-';
    const file = revision === 2 ? packet.f : '-';
    authenticate(pins.authority, current(nonce, revision, intent, file), signature);
    requireProof(revision >= latest.revision && (latest.revision < 1 || latest.intent === intent) &&
      (latest.revision < 2 || latest.file === file));
    latest = {revision,intent,file,nonce,signature};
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
    return finish(packet, fence, dev, ino);
  }

  async function finish(packet, fence, dev, ino) {
    requireProof(fence() && await evidence.observe()===pins.observed);
    observe(1, packet);
    await save?.(snapshot(packet, 'committed'));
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
    const receipt = await reviewer.sign(fileBody(packet));
    packet.fileSignature = receipt.signature;
    packet.f = authenticate(pins.custodian, receipt.body, receipt.signature);
    verifyFile(packet, pins);
    const read = persist('sealed', packet);
    const saved = read();
    verifyFile(saved,pins);
    requireProof(fence() && canonical(image(file)) === canonical(saved.file));
    await save?.(snapshot(saved, 'sealed'));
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

  // The separate custodian retains this evidence outside the reversible
  // directory. No private key, data row or copy of main.sqlite is in it.
  function snapshot(packet, phase) {
    requireProof(held());
    return {
      phase, latest, records: [...records], bags: packet.bags, digest: sha(readFileSync(path)),
      lock: identity(lockPath), registry: identity(join(authority, 'record.sqlite')),
    };
  }

  async function recover() {
    requireProof(recovering && checkpoint);
    const { phase, bags, digest } = checkpoint;
    const committed = phase === 'committed';
    requireProof(committed || phase === 'sealed' || phase === 'bound');
    const names = ['intent', 'creating', 'created'];
    if (!committed) names.push('sealed');
    assert.deepEqual(readdirSync(clone).sort(), [...names, 'controller.lock', 'main.sqlite'].sort());
    assert.deepEqual(checkpoint.records.map(([name]) => name), names);
    for (const [name, hash] of checkpoint.records) {
      requireProof(confirmPhase(clone, name, hash, 0o400));
      records.set(name, hash);
    }
    const read = name => JSON.parse(readFileSync(join(clone, name)));
    const intent = read('intent');
    verifyIntent(intent, pins);
    requireProof(key.length === 32 && sha(key) === intent.keyHash);
    assert.deepEqual(read('creating'), [intent.t, intent.candidate]);
    const created = read('created');
    const fence = () => held() && canonical(created) === canonical([intent.t, ...identity(path)]);
    requireProof(fence() && confirmPhase(clone, 'main.sqlite', digest, committed ? 0o600 : 0o400));
    let packet = { ...intent, bags };
    if (!committed) {
      packet = read('sealed');
      verifyFile(packet, pins);
      requireProof(packet.t === intent.t && packet.bags === bags && canonical(image(file)) === canonical(packet.file));
    }

    // First verify the retained high-water mark, then issue a new challenge.
    // A correct signature for an older revision cannot lower the floor.
    latest = checkpoint.latest;
    const { nonce, revision, intent: t, file: f, signature } = latest;
    requireProof(revision === (phase === 'bound' ? 2 : 1) && t === packet.t && f === (revision === 2 ? packet.f : '-'));
    authenticate(pins.authority, current(nonce, revision, t, f), signature);
    observe(committed ? 1 : null, packet);
    requireProof(await evidence.observe() === pins.observed && fence());
    const verified = { ...packet };
    verifyCommit(verified, fence);
    if (committed) {
      const { dev, ino } = lstatSync(path, { bigint: true });
      packet = (await finish(verified, fence, dev, ino))();
    } else {
      assert.deepEqual(verified.genesis, packet.genesis);
    }
    requireProof(fence() && canonical(image(file)) === canonical(packet.file));
    const pending = latest.revision === 1;
    if (pending) {
      requireProof(call('bind', packet));
      observe(2, packet);
    }
    await save(snapshot(packet, 'bound'));
    return { boundHere: pending, report: await reopen(packet) };
  }

  return { load, build, call, observe, reopen, interrupted, assertStopped, recover,
    saveBound: packet => save(snapshot(packet, 'bound')), close: () => lock.close() };
}
