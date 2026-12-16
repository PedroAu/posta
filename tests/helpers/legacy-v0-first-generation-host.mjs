// Disposable test process. The first process owns both the custodian and
// controller. The next receives only "recover", never an in-memory checkpoint.
import { generateKeyPairSync, randomBytes, webcrypto } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { canonical, requireProof, sha } from './legacy-v0-admin-contract.mjs';
import { authenticate, current } from './legacy-v0-first-generation-contract.mjs';
import { invoke, openController } from './legacy-v0-first-generation-controller.mjs';
import { directory, prepare, restoreObserver } from './legacy-v0-first-generation-review.mjs';

const { subtle } = webcrypto;
const host = process.cwd();
const bundle = join(host, 'archive');
const external = join(host, 'external');

function privateDir(path, pattern) {
  const stat = lstatSync(path);
  requireProof(stat.isDirectory() && (stat.mode & 0o777) === 0o700 && dirname(path) === host &&
    realpathSync(path) === path && pattern.test(basename(path)));
}

function read(dir, name) {
  const path = join(dir, name);
  const stat = lstatSync(path);
  requireProof(stat.isFile() && stat.nlink === 1 && (stat.mode & 0o777) === 0o400 && stat.size > 0 && stat.size < 65536);
  return readFileSync(path);
}

async function wrapKey(usage) {
  const raw = read(external, 'wrapping-key');
  try {
    requireProof(raw.length === 32);
    return await subtle.importKey('raw', raw, 'AES-GCM', false, [usage]);
  } finally { raw.fill(0); }
}

function parameters(iv, authority, intent) {
  const additionalData = Buffer.from(canonical(['POSTA_TEST_COLD_CUSTODY_V1', authority, intent]));
  return { name: 'AES-GCM', iv, additionalData };
}

async function start() {
  // The outer harness owns the whole disposable TMPDIR after SIGKILL.
  const context = { after: fn => process.once('exit', fn) };
  const archiveKey = randomBytes(32);
  const prepared = await prepare(context, generateKeyPairSync('ed25519'), archiveKey);
  const { pins, key, evidence, reviewer } = prepared;
  const clone = directory(context, 'posta-v0-first-clone-');
  const authority = directory(context, 'posta-v0-first-authority-');
  const { authority: id } = invoke(authority, { action: 'init', pins: [pins] });
  const initial = prepared.sign(id);
  const wrapping = await wrapKey('encrypt');
  async function save(checkpoint) {
    if (checkpoint.phase === 'committed') return;
    const bytes = serialize({ pins, key, refs: evidence.refs, archiveKey, checkpoint });
    const iv = randomBytes(12);
    try {
      const encrypted = await subtle.encrypt(parameters(iv, id, initial.t), wrapping, bytes);
      const name = checkpoint.phase === 'bound' ? 'final.gcm' : 'prior.gcm';
      writeFileSync(join(bundle, name), Buffer.concat([iv, Buffer.from(encrypted)]), { flag:'wx', mode:0o400, flush:true });
      const fd = openSync(bundle, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
    } finally { bytes.fill(0); }
  }
  const lab = openController({ pins, key, reviewer, evidence, initial, authority, clone, save });
  const intent = lab.load();
  lab.observe(0, intent);
  requireProof(lab.call('reserve', intent));
  const packet = (await lab.build())();
  requireProof(lab.call('bind', packet));
  lab.observe(2, packet);
  await lab.saveBound(packet);
  process.send({ clone, authority, id, intent: packet.t, file: packet.f });
  await once(process, 'message'); // The fault injector must actually kill this process.
  throw new Error('unexpected_resume');
}

async function recover() {
  const anchor = read(external, 'anchor');
  const { clone, authority, id, intent, file, salt, signature } = JSON.parse(anchor);
  requireProof(typeof salt === 'string' && /^[a-f0-9]{64}$/.test(salt) &&
    anchor.equals(Buffer.from(JSON.stringify({ clone, authority, id, intent, file, salt, signature }))));
  privateDir(clone, /^posta-v0-first-clone-[a-z0-9]{6}$/i);
  privateDir(authority, /^posta-v0-first-authority-[a-z0-9]{6}$/i);
  const encrypted = read(bundle, 'final.gcm');
  const nonce = sha(canonical(['POSTA_TEST_COLD_CHALLENGE_V1', salt, clone, authority, sha(encrypted)]));
  authenticate(id, current(nonce, 2, intent, file), signature);
  const plain = Buffer.from(await subtle.decrypt(parameters(encrypted.subarray(0,12), id, intent),
    await wrapKey('decrypt'), encrypted.subarray(12)));
  let lab, data;
  try {
    data = deserialize(plain);
    const { pins, key, refs, archiveKey, checkpoint } = data;
    requireProof(pins.authority === id && checkpoint.phase === 'bound' && checkpoint.latest.revision === 2 &&
      checkpoint.latest.intent === intent && checkpoint.latest.file === file);
    privateDir(refs.pair.dir, /^posta-v0-materialize-[a-z0-9]{6}$/i);
    privateDir(refs.offline, /^posta-v0-recovery-review-[a-z0-9]{6}$/i);
    const evidence = await restoreObserver(refs, archiveKey);
    // Reuse the full audit, including a new signed query before projection.
    // No signer, initialization, new reservation or fallback package.
    function save(state) {
      requireProof(state.phase === 'bound' && state.latest.intent === intent && state.latest.file === file);
    }
    lab = openController({ recovering:true, pins, key, checkpoint, authority, clone, evidence, save });
    const result = await lab.recover();
    requireProof(result.boundHere === false);
    return result;
  } finally {
    lab?.close();
    data?.key.fill(0);
    data?.archiveKey.fill(0);
    plain.fill(0);
  }
}

try {
  process.umask(0o077);
  requireProof(realpathSync(tmpdir()) === host && /^posta-v0-host-[a-z0-9]{6}$/i.test(basename(host)) &&
    (lstatSync(host).mode & 0o777) === 0o700);
  privateDir(bundle, /^archive$/);
  privateDir(external, /^external$/);
  const [mode] = await once(process, 'message');
  if (mode === 'start') await start();
  requireProof(mode === 'recover');
  process.send(await recover());
} catch {
  process.send({ state:'UNKNOWN', selection:false, activationPermitted:false, ack:false, send:false });
}
process.disconnect();
