// Story 1.1.2, offline only. One dedicated process per request. This database
// and its signing key are outside the simulated authority disk rollback.
// Witness interface (same for both kinds): readRevocation(pin, nonce) returns a
// state signed over a fresh nonce; checkRevocation(pin, expected, signer) reads
// or advances it. Freshness, installation scope and a monotonic revision follow
// the ingress-proof observation (nonce, installationId, witnessRevision). The
// 'external' kind is a local stand-in for the future independent-account service.
import { spawnSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonical, publicId, requireProof, signStatement } from './legacy-v0-admin-contract.mjs';
import { authenticate, scope } from './legacy-v0-first-generation-contract.mjs';

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const directory = /^posta-v0-first-revocation-[a-z0-9]{6}$/i;
const file = 'revocation.sqlite';
const empty = ['0', '-', '-', '-'];
const kinds = ['local', 'external'];
const tag = (pin, op) => `POSTA_TEST_V0_REVOCATION_${pin.kind.toUpperCase()}_${op}_V1`;

function statement(op, { authority, witness, kind }, nonce, state) {
  requireProof(kinds.includes(kind));
  const domain = tag({ kind }, op);
  const [revision, attempt, original, successor] = state;
  requireProof(hash(nonce) && state.length === 4 && (canonical(state) === canonical(empty) ||
    (hash(attempt) && hash(original) && ((revision === '2' && successor === '-') ||
    (revision === '3' && hash(successor) && successor !== original)))));
  return canonical([domain, ...scope, authority, witness, nonce, ...state]);
}

function invoke(name, request) {
  requireProof(typeof name === 'string' && directory.test(name));
  const cwd = join(realpathSync(tmpdir()), name);
  requireProof(realpathSync(cwd) === cwd);
  const child = spawnSync(process.execPath, ['--no-warnings', import.meta.filename], {
    cwd, input: JSON.stringify(request), encoding: 'utf8', env: { TMPDIR: tmpdir() },
    timeout: 5000, killSignal: 'SIGKILL', maxBuffer: 2048,
  });
  requireProof(!child.error && child.status === 0 && child.stderr === '');
  return JSON.parse(child.stdout);
}

export function initRevocation(name, authority, kind = 'local') {
  requireProof(kinds.includes(kind));
  const { witness, dev, ino } = invoke(name, { action:'init', authority, kind });
  requireProof(witness !== authority);
  return { name, authority, witness, dev, ino, kind };
}

export function readRevocation(pin, nonce) {
  return invoke(pin.name, { action:'query', pin, nonce });
}

export function verifyRevocation(pin, nonce, expected, reply) {
  requireProof(canonical(reply.state) === canonical(expected));
  authenticate(pin.witness, statement('CURRENT', pin, nonce, expected), reply.signature);
}

export function checkRevocation(pin, expected, signer) {
  const nonce = randomBytes(32).toString('hex');
  const reply = signer ? invoke(pin.name, {
    action:'advance', pin, nonce, state:expected,
    signature:signStatement(statement('ADVANCE', pin, nonce, expected), signer),
  }) : readRevocation(pin, nonce);
  verifyRevocation(pin, nonce, expected, reply);
}

function identity() {
  const stat = lstatSync(file, { bigint:true });
  requireProof(stat.isFile() && stat.nlink === 1n && (stat.mode & 0o777n) === 0o600n);
  return { dev:String(stat.dev), ino:String(stat.ino) };
}

function serve({ action, authority, kind, pin, nonce, state, signature }) {
  const root = process.cwd();
  requireProof(process.argv.length === 2 && dirname(root) === realpathSync(tmpdir()) &&
    directory.test(basename(root)) && (lstatSync(root).mode & 0o777) === 0o700);
  if (action === 'init') {
    requireProof(!readdirSync('.').length);
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const db = new DatabaseSync(file);
    try {
      db.exec('PRAGMA synchronous=FULL; CREATE TABLE slot(id INTEGER PRIMARY KEY CHECK(id=1), authority TEXT, kind TEXT, role BLOB, state TEXT)');
      requireProof(kinds.includes(kind));
      db.prepare('INSERT INTO slot VALUES(1,?,?,?,?)').run(authority, kind,
        privateKey.export({ type:'pkcs8', format:'der' }), canonical(empty));
      return { witness:publicId(publicKey), ...identity() };
    } finally { db.close(); }
  }
  const { dev, ino } = identity();
  requireProof(pin.name === basename(root) && pin.dev === dev && pin.ino === ino);
  const db = new DatabaseSync(file, { readOnly:action === 'query' });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL');
    if (action === 'advance') db.exec('BEGIN IMMEDIATE');
    else requireProof(action === 'query');
    const row = db.prepare('SELECT authority,kind,role,state FROM slot WHERE id=1').get();
    const role = createPrivateKey({ key:row.role, type:'pkcs8', format:'der' });
    requireProof(row.authority === pin.authority && row.kind === pin.kind && publicId(createPublicKey(role)) === pin.witness);
    if (action === 'advance') {
      authenticate(pin.authority, statement('ADVANCE', pin, nonce, state), signature);
      requireProof(state[0] === '2' || state[0] === '3');
      const previous = state[0] === '2' ? empty : ['2', state[1], state[2], '-'];
      requireProof(db.prepare('UPDATE slot SET state=? WHERE id=1 AND state=?')
        .run(canonical(state), canonical(previous)).changes === 1);
      db.exec('COMMIT');
    }
    const current = JSON.parse(db.prepare('SELECT state FROM slot WHERE id=1').get().state);
    const body = statement('CURRENT', pin, nonce, current);
    return { state:current, signature:signStatement(body, role) };
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    process.umask(0o077);
    process.stdout.write(JSON.stringify(serve(JSON.parse(readFileSync(0, 'utf8')))));
  } catch {
    process.exitCode = 1;
  }
}
