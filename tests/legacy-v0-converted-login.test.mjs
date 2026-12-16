// Story 1.1.2. Exercise first login only on the exact converted image,
// after recovering a lost reply. No second seeding of the expected database.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createConversionAttempt, runConversion } from './helpers/legacy-v0-materialization-fixture.mjs';
import { runLegacyProbe } from './helpers/legacy-v0-stdin.mjs';

const worker = fileURLToPath(new URL('./helpers/legacy-v0-reactivation-fixture.mjs', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');

function snapshot(dir) {
  return readdirSync(dir, { recursive: true }).sort().map(name => {
    const path = join(dir, name);
    const stat = lstatSync(path, { bigint: true });
    return [name, stat.dev, stat.ino, stat.mode, stat.mtimeNs, stat.isFile() ? sha(readFileSync(path)) : null];
  });
}

async function probe(input, expected) {
  const child = await runLegacyProbe(worker, input);
  assert.ok(child.stderr === '' && child.stdout === expected && child.status === (expected === 'closed' ? 1 : 0));
}

test('V0 converted login: recover one attempt, reuse one session and reject revoked replay on a private clone', async t => {
  const pair = createConversionAttempt(t);
  assert.equal((await runConversion(pair, 'create', 'after-verified')).result, 'crashed');
  const before = snapshot(pair.dir);
  assert.equal((await runConversion(pair, 'reconcile')).result, 'reconciled');

  const read = name => readFileSync(join(pair.dir, name));
  const intent = JSON.parse(read('intent.json'));
  const prepared = JSON.parse(read('prepared.json'));
  const verified = JSON.parse(read('verified.json'));
  const image = read('candidate.sqlite');
  const target = lstatSync(join(pair.dir, 'candidate.sqlite'), { bigint: true });
  assert.ok(intent.attempt === pair.attempt && intent.source.digest === pair.source.digest &&
    sha(read('source.sqlite')) === pair.source.digest && prepared.intent === sha(read('intent.json')) &&
    verified.prepared === sha(read('prepared.json')) && verified.result === 'synthetic_only');
  assert.ok(prepared.target.device === String(target.dev) && prepared.target.inode === String(target.ino) &&
    (target.mode & 0o777n) === 0o400n && prepared.target.digest === sha(image));
  const { newPassword, newKey } = pair.witness;
  const input = { image: image.toString('base64'), targetDigest: prepared.target.digest, newPassword, newKey };
  assert.equal(sha(readFileSync(worker)), '823d324c8464db03c19d66f87acc93483f2bc7833bb707cc895342b3fc8634a6');
  await probe({ ...input, targetDigest: pair.source.digest }, 'closed');
  await probe({ ...input, newKey: 'ab'.repeat(32) }, 'key_refused');
  await probe({ ...input, newPassword: 'prior-synthetic-password' }, 'password_refused');
  // The pinned worker reopens after login and logout, rejects the old session
  // and password, checks one idempotent result, then a 409 on revoked replay.
  await probe(input, 'fixture_only');
  assert.equal((await runConversion(pair, 'reconcile')).result, 'reconciled');
  assert.deepEqual(snapshot(pair.dir), before);
});
