// Story 0.2.1, AC4–6. Local contention only. No host fence, issuer or ACK.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync,lstatSync,mkdtempSync,readdirSync,realpathSync,rmSync,writeSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {createExperimentalCooperativeGlobalLock} from '../../server/intake/cooperative-global-lock.mjs';
import {
  bindPrivateIntakeSendFence,reconcilePrivateOrderedSpoolCommit,requireBoundPrivateIntakeSendFence,
} from '../../server/intake/private-async-spool.mjs';
import {initializeSupervisor,observeSyntheticStart,registerNotice,supervisorAllows} from './ingress-consent-supervisor.mjs';
import {privateIntakeFixture} from './private-intake-fixture.mjs';
import {operationalV2AuthorityFixtureIdentity as main} from './operational-v2-authority-fixture.mjs';

const tenantId = 'tenant';
const identity = {installationId:main.installationId,generationId:main.generationId,storeId:'spool'};
const email = 'owner@example.invalid';
const options = {ordered:true,identity,tenantId,resolveToken(token) {
  assert.equal(token,'fixture-secret-token');
  const reference = {version:2,installationId:identity.installationId,tenantId,jobId:'j',contactId:'owner-contact',
    email,subscriptionEpochId:'epoch',purposeId:'purpose',consentSnapshot:[{epochId:'epoch',purposeId:'purpose',active:true}]};
  return {deliveryId:'synthetic-delivery',reference:Buffer.from(JSON.stringify(reference))};
}};

export function openIngress(existing,withGlobalLock,extra = {}) {
  return privateIntakeFixture({...options,withGlobalLock,...extra},existing);
}

export function submitEvent(f,kind) {
  if (kind === 'unsubscribe') return f.coordinator.submitUnsubscribe('fixture-secret-token');
  assert.ok(['Complaint','Bounce'].includes(kind));
  const feedback = kind === 'Bounce'
    ? {bounce:{bounceType:'Permanent',bouncedRecipients:[{emailAddress:email}]}}
    : {complaint:{complainedRecipients:[{emailAddress:email}]}};
  return f.coordinator.submitSns({
    Type:'Notification',MessageId:'synthetic-'+kind,Timestamp:'2026-11-05T12:00:00.000Z',
    Message:JSON.stringify({eventType:kind,mail:{messageId:'provider'},...feedback}),
    TopicArn:'arn:aws:sns:us-east-2:123456789012:posta',SignatureVersion:'2',Signature:'fixture',
    SigningCertURL:'https://sns.us-east-2.amazonaws.com/SimpleNotificationService-fixture.pem',
  });
}

function contender(existing,mode,kind) {
  const child = spawnSync(process.execPath,[
    fileURLToPath(new URL('./ingress-consent-fence-child.mjs',import.meta.url)),mode,kind,JSON.stringify(existing),
  ],{env:{NODE_ENV:'test',TMPDIR:realpathSync(tmpdir())},encoding:'utf8',timeout:15000});
  assert.ifError(child.error);
  if (mode === 'busy') assert.equal(child.status,0,child.stderr);
  else assert.equal(child.signal,'SIGKILL',child.stderr);
  assert.equal(child.stdout,'');
}

async function installation(t) {
  const seed = privateIntakeFixture(options);
  t.after(() => seed.close());
  await seed.coordinator.close();
  const directory = dirname(seed.spoolPath);
  const existing = initializeSupervisor({dir:directory,genesis:seed.genesis});

  return {seed,existing,attach:bindInstallation(existing)};
}

function bindInstallation(existing) {
  const directory = existing.dir;
  return function attach({beforeStart,afterStart} = {}) {
    let active;
    const lock = createExperimentalCooperativeGlobalLock({directory});
    const f = openIngress(existing,lock.withGlobalLock);
    const gate = bindPrivateIntakeSendFence(f.spool,f.scope,lock.withGlobalLock);
    // A test binding without a live peer and pinned MAIN must stay unusable in production.
    assert.throws(() => requireBoundPrivateIntakeSendFence(gate,f.scope,lock.withGlobalLock));
    const checks = [];
    const ingressFence = config => {
      assert.equal(config.installationId,identity.installationId);
      assert.equal(config.generationId,identity.generationId);
      assert.equal(config.tenantId,tenantId);
      return {
        hostId:'synthetic-host',
        withSendFence:gate.withSendFence,
        async syntheticStart(command,commands,read) {
          assert.ok(active);
          const started = observeSyntheticStart(existing,() => gate.assertActive(active),command,commands,read,beforeStart);
          if (started) await afterStart?.();
          throw Error('closed supervisor fixture: no simulated receipt');
        },
        verifySendFence(capability) {
          gate.assertActive(capability);
          active = capability;
          return {held:true,valid:true,hostId:'synthetic-host',generation:config.generationId,
            bootId:'11111111-1111-4111-8111-111111111111',localGeneration:'22222222-2222-4222-8222-222222222222'};
        },
        assertSendingAllowed(capability,tenant) {
          gate.assertActive(capability);
          gate.assertTenant(tenant);
          const allowed = supervisorAllows(existing);
          checks.push(allowed);
          return allowed;
        },
      };
    };
    return {ingressFence,checks,lock,f,async close() { await lock.close(); await f.close(); }};
  };
}

async function denied(t,start,binding,beforeChallenge,expectedState = 'uncertain') {
  const app = await start(t,{privateSender:true,ingressFence:binding.ingressFence,beforeChallenge});
  const response = await app.post();
  assert.equal(response.status,503);
  assert.equal(app.commands.length,0);
  const rows = app.read();
  if (beforeChallenge) {
    assert.equal(rows.attempts.length,1);
    assert.equal(rows.attempts[0].state,expectedState);
  } else {
    assert.deepEqual(rows.jobs,[]);
    assert.deepEqual(rows.attempts,[]);
  }
}

export async function exerciseIngressFence(t,start) {
  await t.test('an active admission excludes the owner before the first check',async t => {
    const {existing,attach} = await installation(t);
    const owner = attach();
    const intake = createExperimentalCooperativeGlobalLock({directory:existing.dir});
    try {
      await intake.withGlobalLock(async capability => {
        await denied(t,start,owner);
        capability.assertHeld();
        assert.deepEqual(owner.checks,[]);
      });
    } finally { await intake.close(); await owner.close(); }
  });

  await t.test('revocation at challenge holds exclusion through settlement and keeps the veto',async t => {
    const {existing,attach} = await installation(t);
    const current = attach();
    let closing,contended = false;
    try {
      await denied(t,start,current,async () => {
        closing = current.lock.close();
        contender(existing,'busy','unsubscribe');
        contended = true;
      },'prepared');
      assert.ok(contended);
      await closing;
      assert.deepEqual(current.checks,[true,true]);
    } finally { await current.close(); }
    const reopened = attach();
    try {
      await denied(t,start,reopened);
      assert.deepEqual(reopened.checks,[false]);
    } finally { await reopened.close(); }
  });

  for (const kind of ['unsubscribe','Bounce','Complaint']) {
    await t.test(kind+' contends before admission, then crashes between commit and confirmation',async t => {
      const {seed,existing,attach} = await installation(t);
      const current = attach();
      try {
        let attempted = false;
        await denied(t,start,current,async () => {
          contender(existing,'busy',kind);
          attempted = true;
        });
        assert.ok(attempted);
        assert.deepEqual(current.checks,[true,true,false]);
        assert.equal(seed.external.prepare('SELECT count(*) n FROM log').get().n,0);
      } finally { await current.close(); }

      // Lost receiver response before staging. No spool row yet. A completely
      // fresh MAIN and coordinator must still see the pre-admission veto.
      const reopened = attach();
      try {
        await denied(t,start,reopened);
        assert.deepEqual(reopened.checks,[false]);
      } finally { await reopened.close(); }

      contender(existing,'crash',kind);
      const state = seed.external.prepare('SELECT state,operation_id FROM state').get();
      assert.equal(state.state,'PREPARED');
      assert.ok(state.operation_id);
      const rows = () => {
        const db = new DatabaseSync(seed.spoolPath,{readOnly:true});
        try { return db.prepare('SELECT id,kind,state,installation,tenant,generation FROM intake_spool_intents').all(); }
        finally { db.close(); }
      };
      const before = rows();
      assert.equal(before.length,1);
      assert.equal(before[0].state,'pending');
      assert.equal(before[0].kind,kind === 'unsubscribe' ? 'unsubscribe' : 'sns');
      assert.equal(before[0].installation,identity.installationId);
      assert.equal(before[0].generation,identity.generationId);
      assert.equal(before[0].tenant,tenantId);
      const recovery = createExperimentalCooperativeGlobalLock({directory:existing.dir});
      try {
        const outcome = await reconcilePrivateOrderedSpoolCommit(seed.spoolOptions,recovery.withGlobalLock);
        assert.deepEqual(outcome,{reconciled:true,operationId:state.operation_id,clean:false,httpAcknowledgementPermitted:false});
      } finally { await recovery.close(); }

      const next = attach();
      try {
        const result = await submitEvent(next.f,kind);
        assert.deepEqual(result,{status:'duplicate',clean:false,httpAcknowledgementPermitted:false});
        assert.deepEqual(rows(),before);
        await denied(t,start,next);
        // The spool itself must veto before even consulting the notice.
        assert.deepEqual(next.checks,[]);
      } finally { await next.close(); }
    });
  }
}

function inspect(root,sql) {
  const db = new DatabaseSync(join(root.dir,'notice.sqlite'));
  try {
    if (sql) db.exec(sql);
    return db.prepare('SELECT * FROM veto').get();
  } finally { db.close(); }
}

async function deniedAfterRestart(t,start,attach) {
  const next = attach();
  try {
    await denied(t,start,next);
    assert.deepEqual(next.checks,[false]);
  } finally { await next.close(); }
}

// Kill the whole owner fixture, including its supervisor and flock holder.
// FD3 reports only synthetic pins and the observed boundary to the parent.
async function crashOwner(t,start,point) {
  assert.equal(process.env.NODE_ENV,'test');
  assert.match(realpathSync(tmpdir()),/^\/tmp\/posta-consent-crash-[a-zA-Z0-9]+$/);
  const {existing,attach} = await installation(t);
  function stop() {
    const [attempt] = app.read().attempts;
    assert.equal(attempt.state,'prepared');
    assert.deepEqual(current.checks,[true,true,true]);
    const proof = JSON.stringify({existing,id:attempt.attempt_id,count:app.commands.length});
    assert.equal(writeSync(3,proof),Buffer.byteLength(proof));
    process.kill(process.pid,'SIGKILL');
    assert.fail('unreachable');
  }
  const current = attach({
    beforeStart:point === 'armed' ? stop : undefined,
    afterStart:point === 'started' ? stop : undefined,
  });
  const app = await start(t,{privateSender:true,ingressFence:current.ingressFence});
  if (point === 'observed') {
    // Interrupt the array append inside BEGIN IMMEDIATE, before marking started.
    app.commands.push = function(entry) {
      Array.prototype.push.call(this,entry);
      stop();
    };
  }
  await app.post();
  assert.fail('owner returned before crash');
}

async function verifyOwnerCrash(t,start,point) {
  const dir = mkdtempSync('/tmp/posta-consent-crash-');
  t.after(() => {
    // SIGKILL bypasses the original MAIN fixture's read-only migration cleanup.
    for (const name of readdirSync(dir).filter(name => name.startsWith('posta-main-v3-'))) {
      const migration = join(dir,name,'migration');
      if (lstatSync(migration,{throwIfNoEntry:false})?.isDirectory()) chmodSync(migration,0o700);
    }
    rmSync(dir,{recursive:true,force:true});
  });
  const child = spawnSync(process.execPath,[
    '--test-name-pattern=^serialized ingress',fileURLToPath(new URL('../operational-owner-test.test.mjs',import.meta.url)),
  ],{env:{NODE_ENV:'test',POSTA_CONSENT_CRASH:point,TMPDIR:dir},
    stdio:['ignore','pipe','pipe','pipe'],encoding:'utf8',timeout:90000});
  assert.ifError(child.error);
  assert.equal(child.signal,'SIGKILL',child.stderr+child.stdout);
  const {existing,id,count} = JSON.parse(child.output[3]);
  assert.equal(dirname(realpathSync(existing.dir)),dir);
  assert.equal(count,point === 'armed' ? 0 : 1);
  const mains = readdirSync(dir).filter(name => name.startsWith('posta-main-v3-'));
  assert.equal(mains.length,1);
  const original = () => {
    const db = new DatabaseSync(join(dir,mains[0],'main.sqlite'),{readOnly:true});
    try { return db.prepare('SELECT attempt_id,state,provider_id FROM maintenance_send_attempts').all().map(row => ({...row})); }
    finally { db.close(); }
  };
  const row = inspect(existing);
  assert.equal(row.generation,existing.generation);
  assert.equal(row.attempt,id);
  assert.equal(row.phase,point === 'started' ? 'started' : 'armed');
  assert.equal(row.pending,0);
  assert.deepEqual(original(),[{attempt_id:id,state:'prepared',provider_id:null}]);
  // A fresh MAIN cannot be protected by the original MAIN's outstanding lease.
  await deniedAfterRestart(t,start,bindInstallation(existing));
  assert.deepEqual(inspect(existing),row);
  assert.equal(lstatSync(join(existing.dir,'unavailable'),{throwIfNoEntry:false}),undefined);
  assert.deepEqual(original(),[{attempt_id:id,state:'prepared',provider_id:null}]);
}

export async function exerciseSupervisorOrder(t,start) {
  const point = process.env.POSTA_CONSENT_CRASH;
  if (point) return crashOwner(t,start,point);
  for (const boundary of ['armed','observed','started']) {
    await t.test('owner SIGKILL at '+boundary+' preserves the veto without a notice',
      t => verifyOwnerCrash(t,start,boundary));
  }

  await t.test('notice wins after the private challenge and durable arm',async t => {
    const {existing,attach} = await installation(t);
    let contended = false;
    const current = attach({beforeStart() {
      contender(existing,'busy','unsubscribe');
      contended = true;
    }});
    try {
      const app = await start(t,{privateSender:true,ingressFence:current.ingressFence});
      assert.equal((await app.post()).status,503);
      assert.ok(contended);
      assert.deepEqual(current.checks,[true,true,true]);
      assert.equal(app.commands.length,0);
      const row = inspect(existing);
      const [attempt] = app.read().attempts;
      assert.equal(row.pending,1);
      assert.equal(row.phase,'armed');
      assert.equal(row.attempt,attempt.attempt_id);
      assert.equal(attempt.state,'uncertain');
    } finally { await current.close(); }
    await deniedAfterRestart(t,start,attach);
  });

  for (const revoke of [false,true]) {
    await t.test('start wins with late notice and '+(revoke?'revocation':'lost response'),async t => {
      const {existing,attach} = await installation(t);
      const entered = Promise.withResolvers(),drain = Promise.withResolvers();
      const current = attach({afterStart() { entered.resolve(); return drain.promise; }});
      const app = await start(t,{privateSender:true,ingressFence:current.ingressFence});
      const request = app.post();
      try {
        await Promise.race([entered.promise,request.then(() => assert.fail('provider not reached'))]);
        assert.equal(app.commands.length,1);
        const row = inspect(existing);
        assert.equal(row.phase,'started');
        assert.equal(row.pending,0);
        const [attempt] = app.read().attempts;
        assert.equal(attempt.state,'prepared');
        assert.equal(row.attempt,attempt.attempt_id);
        let released = false;
        const release = revoke ? current.lock.close().then(() => { released = true; }) : undefined;
        contender(existing,'busy','unsubscribe');
        assert.equal(inspect(existing).pending,1);
        await Promise.resolve();
        assert.equal(released,false);
        drain.resolve();
        assert.equal((await request).status,503);
        await release;
        assert.equal(released,revoke);
        const before = app.read();
        assert.equal(before.attempts.length,1);
        assert.equal(before.attempts[0].state,revoke?'prepared':'uncertain');
        assert.equal(before.attempts[0].attempt_id,row.attempt);
        assert.equal((await app.post()).status,503);
        assert.deepEqual(app.read(),before);
        assert.equal(app.commands.length,1);
      } finally {
        drain.resolve();
        await request;
        await current.close();
      }
      await deniedAfterRestart(t,start,attach);
    });
  }

  await t.test('a competing generation invalidates the armed sender without erasing a notice',async t => {
    const {existing,attach} = await installation(t);
    let changed = false;
    const current = attach({beforeStart() {
      // Fault injection. A second generation should never own the same spool.
      inspect(existing,"UPDATE veto SET generation='unexpected-generation'");
      registerNotice({...existing,generation:'unexpected-generation'});
      changed = true;
    }});
    try {
      const app = await start(t,{privateSender:true,ingressFence:current.ingressFence});
      assert.equal((await app.post()).status,503);
      assert.ok(changed);
      assert.ok(lstatSync(join(existing.dir,'unavailable')).isFile());
      assert.equal(app.commands.length,0);
      assert.equal(app.read().attempts[0].state,'uncertain');
      assert.equal(inspect(existing).pending,1);
      assert.equal(inspect(existing).phase,'armed');
    } finally { await current.close(); }
    await deniedAfterRestart(t,start,attach);
  });

  await t.test('failed commit after the observable call keeps the original arm',async t => {
    const {existing,attach} = await installation(t);
    inspect(existing,`CREATE TRIGGER fail_start BEFORE UPDATE OF phase ON veto
      WHEN NEW.phase='started' BEGIN SELECT raise(ABORT,'lost start'); END`);
    const current = attach();
    try {
      const app = await start(t,{privateSender:true,ingressFence:current.ingressFence});
      assert.equal((await app.post()).status,503);
      assert.equal(app.commands.length,1);
      const [attempt] = app.read().attempts;
      assert.equal(attempt.state,'uncertain');
      const row = inspect(existing);
      assert.equal(row.phase,'armed');
      assert.equal(row.attempt,attempt.attempt_id);
      assert.equal(row.pending,0);
    } finally { await current.close(); }
    await deniedAfterRestart(t,start,attach);
  });

  await t.test('failed notice transaction keeps an independent veto after rollback',async t => {
    const {existing,attach} = await installation(t);
    inspect(existing,"CREATE TRIGGER fail_notice BEFORE UPDATE OF pending ON veto BEGIN SELECT raise(ABORT,'no space'); END");
    assert.throws(() => registerNotice(existing),/no space/);
    assert.equal(inspect(existing).pending,0);
    await deniedAfterRestart(t,start,attach);
  });

  await t.test('incomplete recovery never recreates an empty notice ledger',async t => {
    const {existing,attach} = await installation(t);
    registerNotice(existing);
    assert.throws(() => inspect(existing,'ALTER TABLE veto RENAME TO damaged'),/no such table/);
    await deniedAfterRestart(t,start,attach);
    assert.throws(() => inspect(existing),/no such table/);
  });
}
