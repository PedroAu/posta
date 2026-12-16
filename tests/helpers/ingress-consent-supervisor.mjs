// AC4–6. Test-only model of a single installation. The observable provider is
// a synchronous observation. No network client, positive receipt or clear API.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {closeSync,fsyncSync,lstatSync,openSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const path = root => join(root.dir,'notice.sqlite');
const poison = root => join(root.dir,'unavailable');
const fileId = root => {
  const file = lstatSync(path(root),{bigint:true});
  assert.ok(file.isFile() && file.nlink === 1n);
  return file.dev+':'+file.ino;
};

export function initializeSupervisor(root) {
  const db = new DatabaseSync(path(root));
  const generation = randomUUID();
  try {
    db.exec(`PRAGMA synchronous=FULL;
      CREATE TABLE veto(
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), generation TEXT NOT NULL,
        pending INTEGER NOT NULL CHECK(pending IN (0,1)), attempt TEXT,
        phase TEXT NOT NULL CHECK(phase IN ('idle','armed','started')),
        CHECK((phase='idle')=(attempt IS NULL))
      ) STRICT`);
    db.prepare("INSERT INTO veto VALUES(1,?,0,NULL,'idle')").run(generation);
  } finally { db.close(); }
  return Object.freeze({...root,generation,file:fileId(root)});
}

// Persist refusal independently of a failed ledger transaction. Never infer
// that an unwriteable installation can safely resume after a restart.
function failClosed(root) {
  for (const [name,flags] of [[poison(root),'a'],[root.dir,'r']]) {
    const fd = openSync(name,flags,0o600);
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

export function registerFixtureIngressGap(root) {
  assert.equal(process.env.NODE_ENV,'test');
  assert.ok(!process.env.AWS_LAMBDA_FUNCTION_NAME);
  failClosed(root);
}

function pinned(root) {
  assert.equal(fileId(root),root.file);
  assert.equal(lstatSync(poison(root),{throwIfNoEntry:false}),undefined);
}
function state(db,root) {
  pinned(root);
  const rows = db.prepare('SELECT * FROM veto').all();
  assert.equal(rows.length,1);
  const [row] = rows;
  assert.equal(row.singleton,1);
  assert.equal(row.generation,root.generation);
  return row;
}
const idle = row => row.pending === 0 && row.phase === 'idle' && row.attempt === null;

export function supervisorAllows(root) {
  let db;
  try {
    pinned(root);
    db = new DatabaseSync(path(root),{readOnly:true});
    return idle(state(db,root));
  } catch {
    failClosed(root);
    return false;
  } finally { db?.close(); }
}

// This is the only writer for both competing decisions. Keep BEGIN IMMEDIATE
// across the synchronous observation itself, not merely token issuance.
function serialize(root,operation) {
  let db;
  try {
    pinned(root);
    db = new DatabaseSync(path(root));
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000; BEGIN IMMEDIATE');
    const result = operation(db,state(db,root));
    assert.equal(typeof result,'boolean');
    pinned(root);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try { failClosed(root); }
    catch (markerError) { throw new AggregateError([error,markerError],'notice and independent marker unavailable'); }
    throw error;
  } finally {
    // Closing an unfinished transaction rolls it back after the sticky veto.
    db?.close();
  }
}

function markPending(db,root) {
  assert.equal(db.prepare('UPDATE veto SET pending=1 WHERE singleton=1').run().changes,1);
  assert.equal(state(db,root).pending,1);
}

export function registerNotice(root) {
  serialize(root,db => {
    markPending(db,root);
    return true;
  });
}

// Test-only receipt observer. Never commit the veto and the ordered notice
// separately: an already-pending veto cannot count a second request.
export function registerNoticeAndOccurrence(root, record) {
  assert.equal(process.env.NODE_ENV,'test');
  serialize(root, db => {
    markPending(db,root);
    assert.equal(record(db),true);
    assert.equal(state(db,root).pending,1);
    return true;
  });
}

// Test-only. Record the veto even if the old sender cannot be contained.
// Only a cut inside this transaction can precede this first notice. A later
// retry cannot retroactively establish ordering for a prior commit.
export function registerNoticeWithSenderCut(root,assertHeld,pin,descriptor,afterCut) {
  assert.equal(process.env.NODE_ENV,'test');
  assert.equal(process.platform,'linux');
  const adapter = fileURLToPath(new URL('../linux/ingress_consent_sender_cut.py',import.meta.url));
  return serialize(root,(db,row) => {
    assertHeld();
    let stopped = false;
    if (Number.isSafeInteger(descriptor) && descriptor >= 3 &&
        pin?.file === root.file && pin.generation === row.generation &&
        pin.id === root.id && pin.id === row.attempt && (row.phase === 'armed' || row.phase === 'started')) {
      const result = spawnSync('/usr/bin/python3',['-I','-B',adapter,JSON.stringify(pin.sender)],{
        env:{NODE_ENV:'test'},stdio:['ignore','ignore','pipe',descriptor],timeout:3000,
      });
      stopped = !result.error && result.status === 0;
    }
    // Test rendezvous only. The caller cannot supply a successful result.
    assert.equal(afterCut?.(stopped),undefined);
    assertHeld();
    markPending(db,root);
    return row.pending === 0 && stopped;
  });
}

export function observeSyntheticStart(root,assertActive,command,commands,read,afterArm) {
  const before = read();
  const tags = command.input.EmailTags.filter(tag => tag.Name === 'posta_attempt');
  assert.equal(tags.length,1);
  const id = tags[0].Value;
  assert.equal(before.attempts.length,1);
  assert.equal(before.attempts[0].attempt_id,id);
  assert.equal(before.attempts[0].state,'prepared');
  assertActive();
  // Crash after arming, including during the observation transaction, vetoes
  // all further attempts. The identifier is the original MAIN attempt.
  const armed = serialize(root,(db,row) => {
    if (!idle(row)) return false;
    assertActive();
    assert.equal(db.prepare("UPDATE veto SET attempt=?, phase='armed'").run(id).changes,1);
    return true;
  });
  if (!armed) return false;
  afterArm?.(); // Test interleaving, outside both transactions.
  return serialize(root,(db,row) => {
    if (row.pending !== 0 || row.phase !== 'armed' || row.attempt !== id) return false;
    // A separate writer must still be excluded at the exact observation.
    const competitor = new DatabaseSync(path(root));
    try { assert.throws(() => competitor.exec('BEGIN IMMEDIATE'),error => error.errcode === 5); }
    finally { competitor.close(); }
    assertActive();
    commands.push({name:command.constructor.name,input:command.input,before,held:true});
    assert.equal(db.prepare("UPDATE veto SET phase='started'").run().changes,1);
    return true;
  });
}
