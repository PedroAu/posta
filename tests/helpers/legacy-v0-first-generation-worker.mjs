// Test-only process. A separate private cwd holds the fixed-scope authority.
// Neither process accepts database paths or operational actions.
import { createPrivateKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, fstatSync, lstatSync, readFileSync, realpathSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { canonical, sha, publicId, requireProof, signStatement } from './legacy-v0-admin-contract.mjs';
import { authenticate, current, image, verifyFile, verifyIntent, scope } from './legacy-v0-first-generation-contract.mjs';
import { projectFixture, installFixture } from './legacy-v0-first-generation-checkpoint.mjs';
import { checkTarget, retired, transfer } from './legacy-v0-first-generation-restore.mjs';
import { checkRevocation, initRevocation } from './legacy-v0-first-generation-revocation.mjs';
import { sealClone, writePhase } from './legacy-v0-first-generation-local.mjs';

const restoreLab = /^posta-v0-first-restore-[a-z0-9]{6}$/i.test(basename(process.cwd()));

function init(reviews, witnessDirectory, externalDirectory) {
  requireProof(!readdirSync('.').length);
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const authority = publicId(publicKey);
  const save = (name, data) => writeFileSync(name, data, { mode: 0o400, flag: 'wx', flush: true });
  save('role', privateKey.export({ type: 'pkcs8', format: 'der' }));
  const db = new DatabaseSync('record.sqlite');
  try {
    db.exec('CREATE TABLE binding(scope TEXT PRIMARY KEY, revision INTEGER NOT NULL, t TEXT NOT NULL, f TEXT NOT NULL)');
    db.exec('CREATE TABLE effects(writer TEXT NOT NULL, nonce TEXT PRIMARY KEY)');
    db.prepare("INSERT INTO binding VALUES(?,0,'-','-')").run(canonical(scope));
  } finally { db.close(); }
  const { dev, ino } = lstatSync('record.sqlite', { bigint: true });
  const revocation = restoreLab ? initRevocation(witnessDirectory, authority) : undefined;
  const external = restoreLab ? initRevocation(externalDirectory, authority, 'external') : undefined;
  save('pins', JSON.stringify({ reviews, authority, revocation, external, dev: String(dev), ino: String(ino) }));
  return { authority };
}

function registry(request) {
  const { action, input, nonce, crash } = request;
  const registryPins = JSON.parse(readFileSync('pins', 'utf8'));
  const { revocation, external } = registryPins;
  requireProof(restoreLab === (revocation !== undefined) && restoreLab === (external !== undefined));
  if (restoreLab) requireProof(revocation.authority === registryPins.authority && external.authority === registryPins.authority &&
    revocation.kind === 'local' && external.kind === 'external' && revocation.witness !== external.witness);
  const review = registryPins.reviews.find(p => p.observed === input?.request?.body);
  const pins = { ...review, authority: registryPins.authority };
  requireProof(action === 'observe' || review);
  const stat = lstatSync('record.sqlite', { bigint: true });
  requireProof(stat.isFile() && stat.nlink === 1n && String(stat.dev) === registryPins.dev && String(stat.ino) === registryPins.ino);
  // Wait for a competing authority process; BUSY must not make both lose.
  const db = new DatabaseSync('record.sqlite', { timeout: 10_000 });
  try {
    db.exec('PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const key = canonical(scope);
    const read = () => db.prepare('SELECT revision,t,f FROM binding WHERE scope=?').get(key);
    const prior = read();
    const role = createPrivateKey({ key: readFileSync('role'), format: 'der', type: 'pkcs8' });
    function check({revision,t,f}, signer) {
      if (!restoreLab) return;
      requireProof([0,1,2,3].includes(revision));
      const state = revision < 2 ? ['0','-','-','-'] : revision === 2 ? ['2',t,f,'-'] : ['3',t,input.f,f];
      // External first: it is the witness that survives local disk rollback.
      // Test-only mutation control: 'local-only' drops the external witness.
      for (const pin of request.mutation === 'local-only' ? [revocation] : [external, revocation]) {
        checkRevocation(pin, state, signer);
        // Test-only crash after the external advance and before the local one.
        if (crash === 'between-witnesses' && signer && pin === external && state[0] === '3') process.exit(42);
      }
    }
    check(prior);
    function commit(revision, body) {
      const committed = restoreLab ? read() : prior;
      check(committed, revision === 2 && prior.revision === 1 ? role : undefined);
      if (revision === 3) checkTarget(request.change);
      if (crash === 'before-commit') process.exit(42);
      db.exec('COMMIT');
      if (crash === 'after-commit') process.exit(42);
      check(committed);
      if (revision === 3) checkTarget(request.change);
      if (body === null) return { recorded:true };
      return { revision, signature: signStatement(body, role) };
    }
    if (['replace', 'inspect-replacement', 'probe-write'].includes(action)) {
      requireProof(restoreLab);
      const body = transfer(db, prior, pins, request, receipt => {
        check({ revision:3, t:prior.t, f:receipt }, role);
        if (crash === 'after-revocation') process.exit(42);
      });
      return commit(read().revision, body);
    }
    requireProof(!retired());
    current(nonce, prior.revision, prior.t, prior.f);
    if (action === 'reserve') {
      verifyIntent(input, pins);
      requireProof(prior.revision === 0 || prior.t === input.t);
      if (prior.revision === 0) requireProof(db.prepare('UPDATE binding SET revision=1,t=? WHERE scope=? AND revision=0').run(input.t, key).changes === 1);
    } else if (action === 'bind') {
      verifyFile(input, pins);
      requireProof(prior.t === input.t && (prior.revision === 1 || prior.f === input.f));
      if (prior.revision === 1) requireProof(db.prepare('UPDATE binding SET revision=2,f=? WHERE scope=? AND revision=1 AND t=?')
        .run(input.f, key, input.t).changes === 1);
    } else requireProof(action === 'observe');
    const { revision, t, f } = read();
    return commit(revision, current(nonce, revision, t, f));
  } finally { db.close(); }
}

// The controller keeps the local exclusion across this subprocess. Exit before
// or after COMMIT without returning the head or any file receipt.
async function interruptCommit({input,pins,nonce,signature,secret,created,crash}) {
  verifyIntent(input,pins);
  authenticate(pins.authority,current(nonce,1,input.t,'-'),signature);
  const fence=()=>{
    const stat=lstatSync('main.sqlite',{bigint:true});
    return stat.isFile() && stat.nlink===1n && (stat.mode & 0o777n)===0o600n &&
      canonical([input.t,String(stat.dev),String(stat.ino)])===canonical(created);
  };
  requireProof(fence() && sha(readFileSync('main.sqlite'))===input.candidate);
  const db=new DatabaseSync('main.sqlite');
  const key=Buffer.from(secret,'hex');
  try {
    await installFixture(db,input,key,fence,()=>{
      if (crash === 'before-commit') process.exit(42);
    });
    requireProof(!db.isTransaction && fence());
    process.exit(42);
  } finally {key.fill(0);db.close();}
}

async function reopen({ input, pins, nonce, signature, secret }) {
  verifyFile(input, pins);
  authenticate(pins.authority, current(nonce, 2, input.t, input.f), signature);
  const path = pathToFileURL('main.sqlite');
  const unchanged = () => canonical(image(path)) === canonical(input.file);
  requireProof(unchanged());
  const db = new DatabaseSync(path, { readOnly: true });
  const integrityKey = Buffer.from(secret, 'hex');
  const { dev, ino } = lstatSync(path, { bigint: true });
  const fence = () => {
    const now = lstatSync(path, { bigint: true });
    return now.dev === dev && now.ino === ino && now.nlink === 1n;
  };
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
    const report = await projectFixture(db, input, integrityKey, fence);
    requireProof(unchanged());
    return report;
  } finally { integrityKey.fill(0); db.close(); }
}

try {
  process.umask(0o077);
  const root = process.cwd();
  const data = JSON.parse(readFileSync(0, 'utf8'));
  requireProof(dirname(root) === realpathSync(tmpdir()) && (lstatSync(root).mode & 0o777) === 0o700 && process.argv.length === 2);
  let result;
  if (['reopen','interrupt-commit','interrupt-write','interrupt-seal'].includes(data.action)) {
    requireProof(/^posta-v0-first-clone-[a-z0-9]{6}$/i.test(basename(root)));
    if (data.action === 'interrupt-write') {
      if (data.phase === 'main.sqlite') {
        const source = fstatSync(3);
        requireProof(data.body === undefined && source.isFile() && source.nlink === 1 &&
          source.size === data.size && source.size > 0 && source.size <= 64 * 1024 * 1024);
        const bytes = readFileSync(3);
        closeSync(3);
        requireProof(bytes.length === data.size && sha(bytes) === data.digest);
        writePhase('.', data.phase, bytes, data.crash);
      } else {
        writePhase('.', data.phase, Buffer.from(data.body, 'base64'), data.crash);
      }
    }
    if (data.action === 'interrupt-seal') {
      const stat = lstatSync('main.sqlite',{bigint:true});
      requireProof(stat.isFile() && stat.nlink===1n && String(stat.dev)===data.dev && String(stat.ino)===data.ino &&
        (stat.mode & 0o777n)===0o600n && sha(readFileSync('main.sqlite'))===data.digest);
      sealClone('.',data.crash);
    }
    if (data.action === 'interrupt-commit') await interruptCommit(data);
    requireProof(data.action === 'reopen');
    result = await reopen(data);
  } else {
    requireProof(restoreLab || /^posta-v0-first-authority-[a-z0-9]{6}$/i.test(basename(root)));
    result = data.action === 'init' ? init(data.pins, data.witnessDirectory, data.externalDirectory) : registry(data);
  }
  process.stdout.write(JSON.stringify(result));
} catch {
  process.stdout.write('null');
}
