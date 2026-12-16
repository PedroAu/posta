// A disposable controller. Its parent is only the external test custodian
// and fault injector. It cannot inherit the controller's SQLite connection.
import { once } from 'node:events';
import { lstatSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { requireProof, sha } from './legacy-v0-admin-contract.mjs';
import { openController } from './legacy-v0-first-generation-controller.mjs';

async function request(action, payload) {
  process.send({ action, payload });
  const [value] = await once(process, 'message');
  requireProof(value);
  return value;
}

function privateLab(path, prefix) {
  const dir = realpathSync(path);
  requireProof(dirname(dir) === realpathSync(tmpdir()) && (lstatSync(dir).mode & 0o777) === 0o700 &&
    basename(dir).startsWith(prefix) && /^[a-z0-9]{6}$/i.test(basename(dir).slice(prefix.length)));
  return dir;
}

async function run({ mode, pins, key, authority, source, initial, checkpoint, expected, lostReply }) {
  let lab;
  try {
    process.umask(0o077);
    const recovering = mode === 'recover';
    requireProof(recovering || mode === 'start');
    if (recovering) requireProof(checkpoint && !initial && sha(JSON.stringify(checkpoint)) === expected);
    const save = state => request('save', state);
    lab = openController({
      pins, key, recovering, initial, checkpoint, save,
      clone: privateLab(process.cwd(), 'posta-v0-first-clone-'),
      authority: privateLab(authority, 'posta-v0-first-authority-'),
      evidence: { candidate: join(privateLab(source, 'posta-v0-materialize-'), 'candidate.sqlite'),
        observe: () => request('observe') },
      reviewer: { sign: body => request('sign', body) },
    });
    if (recovering) return await lab.recover();
    const intent = lab.load();
    lab.observe(0, intent);
    requireProof(lab.call('reserve', intent));
    const packet = (await lab.build())();
    if (lostReply) {
      lab.call('bind', packet, 'after-commit');
      await request('lost-reply');
    } else {
      requireProof(lab.call('bind', packet));
      lab.observe(2, packet);
      await lab.saveBound(packet);
    }
    throw new Error('expected_controller_interruption');
  } finally {
    lab?.close();
    key?.fill(0);
  }
}

const [message] = await once(process, 'message');
const result = await run(message).catch(() => ({ state: 'UNKNOWN', selection: false, ack: false, send: false }));
process.send({ action: 'result', payload: result });
process.disconnect();
