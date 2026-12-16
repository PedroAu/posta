// Feasibility proof for a future authenticated profile only. Never route a
// stored reference through current auth handlers or relax the legacy reader.
import assert from 'node:assert/strict';
import {createHash,createHmac,randomBytes,randomUUID} from 'node:crypto';
import {chmodSync,copyFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {findSessionUser} from '../server/session-identity.mjs';
import {beginMainCheckpointV2Mutation,closeMainCheckpointV2Gateway,finishMainCheckpointV2Mutation,
  openMainCheckpointV2Gateway} from '../server/intake/main-checkpoint-v2-gateway.mjs';
import {isolateOwnerRevision,setup} from './helpers/owner-revision-live.mjs';
import {journalConfig} from './helpers/owner-revision-history.mjs';

const prefix = '\u001fowner-ref-v1:';
const lookupId = 'lookup-lab';
const actor = 'user:1', tenant = 'tenant';

function apply(db,event,reference,fingerprint) {
  if (event.kind === 'login') {
    db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(prefix+reference,actor,event.expires);
    db.prepare("INSERT INTO login_operations VALUES(?,?,?,?,?,'active',?,?)")
      .run(event.id,tenant,actor,fingerprint(reference),prefix+reference,event.expires,event.created);
    assert.equal(findSessionUser(db,prefix+reference,Date.parse(event.created)),undefined);
    assert.equal(findSessionUser(db,reference,Date.parse(event.created)),undefined);
  } else {
    assert.equal(db.prepare('DELETE FROM sessions WHERE token=?').run(prefix+reference).changes,1);
    db.prepare('INSERT INTO logout_operations VALUES(?,?,?,?,?)')
      .run(event.id,reference,tenant,actor,event.created);
    db.prepare("INSERT INTO logout_operation_keys VALUES(?,?,'confirmed')").run(event.id,lookupId);
  }
}

function transition(gateway,root,mutate) {
  beginMainCheckpointV2Mutation(gateway,root);
  mutate();
  return finishMainCheckpointV2Mutation(gateway).commitment;
}

function reopen(pair,path,events,expected,fingerprint,alter) {
  // No issue key, lookup key, password or bearer is available on this path.
  const final = new DatabaseSync(pair.active.path,{readOnly:true});
  const replay = new DatabaseSync(path);
  let gateway;
  try {
    const revoked = final.prepare('SELECT * FROM login_operations').all();
    assert.equal(revoked.length,2);
    assert.ok(revoked.every(r => r.state === 'revoked' && r.session_token === null));
    assert.equal(final.prepare('SELECT count(*) n FROM sessions').get().n,0);
    const logouts = final.prepare('SELECT * FROM logout_operations JOIN logout_operation_keys USING(operation_id)').all();
    assert.equal(logouts.length,2);
    alter?.(logouts,revoked);
    assert.ok(revoked.every(r => r.tenant === tenant && r.user_id === actor),'wrong login principal');
    const byFingerprint = new Map();
    for (const row of logouts) {
      assert.equal(row.key_id,lookupId);
      assert.equal(row.state,'confirmed');
      assert.equal(row.tenant,tenant);
      assert.equal(row.user_id,actor);
      const key = fingerprint(row.request_fingerprint);
      if (byFingerprint.has(key)) throw new Error('ambiguous reference');
      byFingerprint.set(key,row.request_fingerprint);
    }
    replay.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN');
    const config = journalConfig(pair,replay);
    let root = config.genesis.snapshot;
    gateway = openMainCheckpointV2Gateway({...config,expectedRoot:root});
    for (const [index,{kind,id}] of events.entries()) {
      const row = (kind === 'login' ? revoked : logouts).find(r => r.operation_id === id);
      const reference = kind === 'login' ? byFingerprint.get(row.request_fingerprint) : row.request_fingerprint;
      assert.ok(reference);
      if (kind === 'login') byFingerprint.delete(row.request_fingerprint);
      root = transition(gateway,root,() => apply(replay,{kind,id,expires:row.expires,created:row.created},reference,fingerprint));
      assert.equal(root,expected[index],'divergent checkpoint at '+index);
    }
    assert.equal(byFingerprint.size,0);
    assert.equal(expected.length,events.length);
  } finally {
    if (gateway) closeMainCheckpointV2Gateway(gateway);
    replay.close();
    final.close();
  }
}

test('proposed owner references reconstruct every V2 session root after two reverse-order logouts',
  {skip:process.platform !== 'linux' || process.getuid() === 0}, async t => {
    if (isolateOwnerRevision(t,import.meta.url)) return;
    const {pair} = await setup(t,{revision:true});
    const path = pair.active.path+'.replay';
    copyFileSync(pair.target.path,path);
    chmodSync(path,0o600);
    const anchor = JSON.parse(pair.target.anchorBytes);
    const scope = ['owner-ref-v1',anchor.installationId,anchor.storeId,tenant,anchor.generationId,anchor.epochId,
      actor,pair.selection.archive.campaign,anchor.ownerEmail];
    const fingerprint = reference => createHash('sha256').update(JSON.stringify(['login',scope,reference])).digest('hex');
    const events = [],roots = [];
    const active = new DatabaseSync(pair.active.path);
    const key = randomBytes(32);
    let gateway;
    try {
      active.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; BEGIN IMMEDIATE');
      const config = journalConfig(pair,active);
      let root = config.genesis.snapshot;
      gateway = openMainCheckpointV2Gateway({...config,expectedRoot:root});
      const refs = [0,1].map(() => createHmac('sha256',key)
        .update(JSON.stringify(['lookup',scope,randomBytes(32).toString('hex')])).digest('hex'));
      for (const [kind,index] of [['login',0],['login',1],['logout',1],['logout',0]]) {
        const now = Date.now();
        const event = {kind,id:randomUUID(),created:new Date(now).toISOString(),expires:now+604800000};
        root = transition(gateway,root,() => apply(active,event,refs[index],fingerprint));
        events.push({kind,id:event.id});
        roots.push(root);
      }
      active.exec('COMMIT');
    } finally {
      key.fill(0);
      if (gateway) closeMainCheckpointV2Gateway(gateway);
      active.close();
    }
    reopen(pair,path,events,roots,fingerprint);
    assert.throws(() => reopen(pair,path,events,roots,fingerprint,([a,b]) => {
      [a.request_fingerprint,b.request_fingerprint] = [b.request_fingerprint,a.request_fingerprint];
    }),/divergent checkpoint at 2/);
    assert.throws(() => reopen(pair,path,events,roots,fingerprint,([a,b]) => {
      b.request_fingerprint = a.request_fingerprint;
    }),/ambiguous reference/);
    assert.throws(() => reopen(pair,path,events,roots,fingerprint,(_rows,logins) => {
      logins[0].user_id = 'other';
    }),/wrong login principal/);
    const tampered = roots.slice();
    tampered[1] = '0'.repeat(64);
    assert.throws(() => reopen(pair,path,events,tampered,fingerprint),/divergent checkpoint at 1/);
  });
