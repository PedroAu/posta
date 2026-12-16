// Story 1.1.2 AC4. Synthetic process loss with surviving independent storage.
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { canonical, sha } from './helpers/legacy-v0-admin-contract.mjs';
import { authenticate, current } from './helpers/legacy-v0-first-generation-contract.mjs';
import { challenge, inventory, worker } from './helpers/legacy-v0-first-generation-controller.mjs';
import { directory } from './helpers/legacy-v0-first-generation-review.mjs';

const script = new URL('./helpers/legacy-v0-first-generation-host.mjs', import.meta.url);
const closed = { state:'UNKNOWN', selection:false, activationPermitted:false, ack:false, send:false };
const projected = { boundHere:false, report: {
  ...closed, result:'synthetic_projection_0019', receiptCount:0, candidateOnly:true, authorityVerified:false,
  migrationSourceEligible:false,
} };

function publish(dir, name, bytes) {
  writeFileSync(join(dir, name), bytes, { flag:'wx', mode:0o400, flush:true });
  const fd = openSync(dir, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Retain only the independent test storage. No key or packet goes into the
// restart message. The authority signs its normal response to a fresh nonce,
// not an approval of the archive or of the historical V0 data.
function pin(root, message) {
  const { clone } = message;
  const contender = new DatabaseSync(join(clone, 'controller.lock'));
  try {
    contender.exec('PRAGMA busy_timeout=0');
    assert.throws(() => contender.exec('BEGIN EXCLUSIVE'), { errcode:5 });
  } finally { contender.close(); }
  attest(root, message);
}

function attest(root, { clone, authority, id, intent, file }) {
  const salt = challenge();
  const digest = sha(readFileSync(join(root, 'archive', 'final.gcm')));
  const nonce = sha(canonical(['POSTA_TEST_COLD_CHALLENGE_V1', salt, clone, authority, digest]));
  const reply = spawnSync(process.execPath, ['--no-warnings', worker], {
    cwd:authority, env:{ TMPDIR:root }, input:JSON.stringify({ action:'observe', nonce }),
    encoding:'utf8', timeout:30_000, killSignal:'SIGKILL',
  });
  assert.equal(reply.status, 0);
  assert.ok(!reply.stderr && reply.stdout.length <= 1024);
  const { signature } = JSON.parse(reply.stdout);
  authenticate(id, current(nonce, 2, intent, file), signature);
  publish(join(root, 'external'), 'anchor', JSON.stringify({ clone, authority, id, intent, file, salt, signature }));
}

async function run(root, mode) {
  const child = fork(script, [], { cwd:root, env:{ TMPDIR:root }, execArgv:['--no-warnings'],
    timeout:30_000, killSignal:'SIGKILL', silent:true });
  let result, fault, interrupted = false, output = false;
  child.stdout.on('data', () => { output = true; });
  child.stderr.on('data', () => { output = true; });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  child.once('message', message => {
    try {
      if (mode === 'recover') { result = message; return; }
      pin(root, message);
      interrupted = child.kill('SIGKILL');
    } catch (error) { fault = error; child.kill('SIGKILL'); }
  });
  child.send(mode);
  const status = await exit;
  if (fault) throw fault;
  assert.equal(output, false);
  if (mode === 'start') {
    assert.ok(interrupted);
    assert.deepEqual(status, { code:null, signal:'SIGKILL' });
  } else {
    assert.deepEqual(status, { code:0, signal:null });
    assert.ok(result);
    return result;
  }
}

async function loseHost(t) {
  const root = realpathSync(directory(t, 'posta-v0-host-'));
  const trust = join(root, 'external');
  const archive = join(root, 'archive');
  mkdirSync(trust, { mode:0o700 });
  mkdirSync(archive, { mode:0o700 });
  const key = randomBytes(32);
  try { publish(trust, 'wrapping-key', key); } finally { key.fill(0); }
  await run(root, 'start');
  const { clone, authority } = JSON.parse(readFileSync(join(trust, 'anchor')));
  const histories = readdirSync(root).filter(name => name.startsWith('posta-v0-recovery-review-'));
  assert.equal(histories.length, 1);
  const history = join(root, histories[0]);
  async function check(expected) {
    const inspect = () => [clone, authority, archive, trust, history].map(inventory);
    const before = inspect();
    assert.deepEqual(await run(root, 'recover'), expected);
    assert.deepEqual(inspect(), before);
  }
  return { root, clone, authority, archive, trust, history, check };
}

test('AC4 cold custody: fresh processes can repeatedly verify BOUND with no surviving controller or custodian', async t => {
  const { check } = await loseHost(t);
  await check(projected);
  await check(projected);
});

test('AC4 cold custody: never infer missing keys or anchor, use a prior archive, or adopt a different inode', async t => {
  const { root, clone, authority, trust, archive, history, check } = await loseHost(t);
  const original = join(root, 'offline');
  for (const [dir, name] of [[trust,'wrapping-key'], [trust,'anchor'], [archive,'final.gcm'],
    [clone,'main.sqlite'], [authority,'record.sqlite'], [history,'history.gcm']]) {
    const path = join(dir, name);
    renameSync(path, original);
    await check(closed);
    let replacement = readFileSync(original);
    if (name === 'anchor') {
      const record = JSON.parse(replacement);
      const duplicate = join(root, 'extra');
      publish(dir, name, JSON.stringify({ ...record, extra: true }));
      await check(closed);
      renameSync(path, duplicate);
      record.signature = (record.signature.startsWith('0') ? '1' : '0') + record.signature.slice(1);
      replacement = Buffer.from(JSON.stringify(record));
    } else if (dir === trust || dir === archive || dir === history) replacement[0] ^= 1;
    publish(dir, name, replacement);
    replacement.fill(0);
    await check(closed);
    renameSync(original, path);
  }
  const final = join(archive, 'final.gcm');
  renameSync(final, original);
  publish(archive, 'final.gcm', readFileSync(join(archive, 'prior.gcm')));
  await check(closed);
  // Even a valid BOUND signature over a fresh challenge incorporating
  // this old archive cannot promote the archive's sealed-only checkpoint.
  const anchor = join(trust, 'anchor');
  const latest = join(root, 'latest');
  renameSync(anchor, latest);
  attest(root, JSON.parse(readFileSync(latest)));
  await check(closed);
  renameSync(latest, anchor);
  renameSync(original, final);
  await check(projected);
});

test('AC4 cold custody: reject an intact old archive paired with an authority rolled back to RESERVED', async t => {
  const { archive, authority, check } = await loseHost(t);
  const db = new DatabaseSync(join(authority, 'record.sqlite'));
  try { assert.equal(db.prepare("UPDATE binding SET revision=1,f='-' WHERE revision=2").run().changes, 1); }
  finally { db.close(); }
  await check(closed);
  renameSync(join(archive, 'prior.gcm'), join(archive, 'final.gcm'));
  await check(closed);
});
