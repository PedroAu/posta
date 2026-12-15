// Separate test process. Receives only a signed commitment and the lab slot.
// No source DB, credential or archive key is needed by the witness.
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonical, publicId, requireProof, signStatement, verifyCut, witnessStatement } from './legacy-v0-admin-contract.mjs';

function write(name, data) {
  const fd = openSync(name, 'wx', 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
  const directory = openSync('.', 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function privateRead(name) {
  const info = lstatSync(name);
  requireProof(info.isFile() && info.nlink === 1 && (info.mode & 0o777) === 0o600);
  return readFileSync(name);
}

function initialize(custodian) {
  requireProof(readdirSync('.').length === 0);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const pins = { slot: randomUUID(), custodian, witness: publicId(publicKey) };
  requireProof(custodian !== pins.witness);
  write('role.der', privateKey.export({ type: 'pkcs8', format: 'der' }));
  write('pins', JSON.stringify(pins));
  write('slot.sqlite', '');
  const db = new DatabaseSync('slot.sqlite');
  try {
    db.exec('CREATE TABLE review(slot TEXT PRIMARY KEY, revision INTEGER NOT NULL, cut TEXT, signature TEXT)');
    db.prepare('INSERT INTO review VALUES(?,0,NULL,NULL)').run(pins.slot);
  } finally { db.close(); }
  return pins;
}

function observe({ action, request, crashAt }) {
  requireProof(action === 'record' || action === 'lookup');
  const { slot, custodian, witness } = JSON.parse(privateRead('pins'));
  const cut = verifyCut(request, slot, custodian);
  const body = witnessStatement(slot, cut, custodian, witness);
  const reservation = canonical([slot, cut]);
  const readOnly = action === 'lookup';
  const info = lstatSync('slot.sqlite');
  requireProof(info.isFile() && info.nlink === 1 && (info.mode & 0o777) === 0o600);
  const db = new DatabaseSync('slot.sqlite', { readOnly });
  try {
    db.exec(readOnly ? 'BEGIN' : 'PRAGMA busy_timeout=5000; BEGIN IMMEDIATE');
    const row = db.prepare('SELECT * FROM review WHERE slot=?').get(slot);
    if (row?.revision === 1) {
      requireProof(row.cut === cut && privateRead('reservation').toString() === reservation);
      return { body, signature: row.signature };
    }
    requireProof(!readOnly && row?.revision === 0 && row.cut === null && row.signature === null);
    // Exclusive independent file survives a DB rollback. A partial claim
    // prevents a second signature even when the prior commit is uncertain.
    write('reservation', reservation);
    const key = createPrivateKey({ key: privateRead('role.der'), type: 'pkcs8', format: 'der' });
    requireProof(publicId(createPublicKey(key)) === witness);
    const signature = signStatement(body, key);
    requireProof(db.prepare(`UPDATE review SET revision=1, cut=?, signature=?
      WHERE slot=? AND revision=0 AND cut IS NULL AND signature IS NULL`).run(cut, signature, slot).changes === 1);
    if (crashAt === 'before-commit') process.exit(42);
    db.exec('COMMIT');
    if (crashAt === 'after-commit') process.exit(42);
    return { body, signature };
  } finally { db.close(); }
}

try {
  process.umask(0o077);
  const root = process.cwd();
  requireProof(dirname(root) === realpathSync(tmpdir()) && /^posta-v0-witness-[a-z0-9]{6}$/i.test(basename(root)) &&
    (lstatSync(root).mode & 0o777) === 0o700 && process.argv.length === 2);
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const response = input.action === 'initialize' ? initialize(input.custodian) : observe(input);
  process.stdout.write(JSON.stringify(response));
} catch {
  process.stdout.write('null');
}
