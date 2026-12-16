// AC4, one physical handoff of a sealed synthetic 0018. No activation path.
// The caller holds BEGIN IMMEDIATE on the authority through the entire effect.
import { createPublicKey } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical, publicId, requireProof, sha } from './legacy-v0-admin-contract.mjs';
import { authenticate, scope, verifyFile } from './legacy-v0-first-generation-contract.mjs';

export function restoreBody(packet, { target, file, signer }) {
  const key = createPublicKey({ key: Buffer.from(signer, 'hex'), type:'spki', format:'der' });
  requireProof(key.asymmetricKeyType === 'ed25519' && publicId(key) === signer);
  requireProof(typeof target === 'string' && /^posta-v0-first-clone-[a-z0-9]{6}$/i.test(target));
  requireProof(Array.isArray(file) && file.length === 4 &&
    file.slice(0, 2).every(n => typeof n === 'string' && /^(0|[1-9][0-9]*)$/.test(n)) &&
    (file[0] !== packet.file[0] || file[1] !== packet.file[1]) &&
    file[2] === packet.file[2] && file[3] === packet.file[3]);
  return canonical(['POSTA_TEST_V0_RESTORE_OWNER_V1', ...packet.identity, packet.t, '2', packet.f,
    ...packet.file, '3', target, ...file, signer, 'LAB_OFFLINE_ONLY']);
}

export function custodyBody(body, signature) {
  return canonical(['POSTA_TEST_V0_RESTORE_CUSTODY_V1', sha(body), signature]);
}

export function restored(nonce, packet, receipt) {
  requireProof(typeof nonce === 'string' && /^[0-9a-f]{64}$/.test(nonce));
  return canonical(['POSTA_TEST_V0_RESTORED_V1', ...scope, nonce, '3', packet.t, packet.f, receipt]);
}

export function probeBody(nonce, receipt) {
  requireProof(typeof nonce === 'string' && /^[0-9a-f]{64}$/.test(nonce));
  return canonical(['POSTA_TEST_V0_RESTORE_PROBE_V1', nonce, receipt]);
}

// Pathnames are still cooperatively excluded. Bind each read to one open
// inode and reject changes during the read, including a swap back to it.
export function checkTarget({ target, file }) {
  requireProof(typeof target === 'string' && /^posta-v0-first-clone-[a-z0-9]{6}$/i.test(target));
  const dir = join(process.cwd(), '..', target);
  const path = join(dir, 'main.sqlite');
  const parent = lstatSync(dir, { bigint:true });
  requireProof(parent.isDirectory() && (parent.mode & 0o777n) === 0o700n);
  const before = lstatSync(path, { bigint:true });
  const check = stat => requireProof(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o400n &&
    stat.ctimeNs === before.ctimeNs && String(stat.dev) === file[0] && String(stat.ino) === file[1] &&
    String(stat.size) === file[2]);
  check(before);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    check(fstatSync(fd, { bigint:true }));
    requireProof(sha(readFileSync(fd)) === file[3]);
    check(fstatSync(fd, { bigint:true }));
    check(lstatSync(path, { bigint:true }));
    requireProof(!readdirSync(dir).some(name => name.startsWith('main.sqlite-')));
    const after = lstatSync(dir, { bigint:true });
    requireProof(after.dev === parent.dev && after.ino === parent.ino && after.ctimeNs === parent.ctimeNs);
  } finally { closeSync(fd); }
}

function verifyTarget(packet, change, pins) {
  const { owner, custodian } = change;
  requireProof(canonical(Object.keys(change).sort()) === canonical(['custodian','file','owner','signer','target']) &&
    ![pins.owner,pins.custodian,pins.witness,pins.authority].includes(change.signer));
  const body = restoreBody(packet, change);
  authenticate(pins.owner, body, owner);
  const receipt = authenticate(pins.custodian, custodyBody(body, owner), custodian);
  checkTarget(change);
  return receipt;
}

export function retired() {
  return lstatSync('retired', { throwIfNoEntry: false });
}

export function transfer(db, prior, pins, { action, input, change, nonce, writer, signature }, revoke) {
  verifyFile(input, pins);
  requireProof(db.isTransaction && prior.t === input.t && (prior.revision === 2 || prior.revision === 3));
  const key = canonical(scope);
  if (prior.revision === 2) requireProof(!retired() && prior.f === input.f);
  const receipt = change ? verifyTarget(input, change, pins) : null;
  if (action === 'replace') {
    requireProof(prior.revision === 2 && receipt && !db.prepare('SELECT 1 FROM effects').get());
    restored(nonce, input, receipt);
    // A partial retirement, including a crash before SQLite COMMIT, must never
    // be interpreted as permission to resume the previous writer.
    revoke(receipt);
    writeFileSync('retired', receipt, { flag:'wx', mode:0o400, flush:true });
    const fd = openSync('.', 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    requireProof(db.prepare('UPDATE binding SET revision=3,f=? WHERE scope=? AND revision=2 AND t=? AND f=?')
      .run(receipt, key, input.t, input.f).changes === 1);
  } else if (prior.revision === 3) {
    const marker = retired();
    requireProof(receipt && prior.f === receipt && marker?.isFile() && marker.nlink === 1 &&
      (marker.mode & 0o777) === 0o400 && readFileSync('retired','utf8') === receipt);
  }
  if (action === 'probe-write') {
    requireProof(writer === prior.f && (prior.revision === 3 || !change));
    const body = probeBody(nonce, writer);
    if (prior.revision === 3) authenticate(change.signer, body, signature);
    // The only writable payload is a test sentinel in this same transaction.
    requireProof(db.prepare('INSERT INTO effects(writer,nonce) VALUES(?,?)').run(writer,nonce).changes === 1);
    return null;
  }
  requireProof(action === 'replace' || (action === 'inspect-replacement' && prior.revision === 3));
  return restored(nonce, input, receipt);
}
