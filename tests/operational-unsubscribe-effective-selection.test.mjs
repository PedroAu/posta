import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createMainV3Fixture, createMainV3Supervisor, createMainV3Diagnostics } from './helpers/operational-main-v3-fixture.mjs';
import { runOperationalDomainRequests } from '../server/intake/operational-domain-coordinator.mjs';
import { requestOperationalDomainOperation } from '../server/intake/operational-domain-channel.mjs';
import { inspectOperationalPublicTokenLookupRecoveryLatchFixture, executeOperationalScheduleTick } from '../server/intake/operational-main-coordinator-context-engine.mjs';
import { closeOperationalSupervisorSession } from '../server/intake/operational-supervisor-scope.mjs';
import { closeProviderDiagnosticsChannel } from '../server/intake/operational-provider-diagnostics-channel.mjs';
import { domainChannelPair } from './helpers/domain-channel-pair.mjs';
import { checkpointBusinessCatalogueHashV2 } from '../server/intake/stage-revision-identity-schema-v2.mjs';
import { REVISION_IDENTITY_SCHEMA_PINS } from '../server/campaign-revision-identity-schema-compiled.mjs';

const enabled = process.platform === 'linux';
const options = revisionIdentity => ({ staging: true, compact: true, runtimeStatus: true,
  reviewedBatchSchema: true, queueControls: true, revisionIdentity, contacts: 1 });
const request = (token = 'absent-token') => ({ operation: 'intake.unsubscribe.inspect', operationId: randomUUID(), session: '', payload: { token } });
const observations = f => f.calls.filter(method => method === 'observeHead').length;

function alterUnrelatedEntity(path) {
  const db = new DatabaseSync(path);
  try {
    const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='entities'").all();
    for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
    db.exec("UPDATE entities SET data=data||' ' WHERE id='campaign'");
    for (const trigger of triggers) db.exec(trigger.sql);
  } finally { db.close(); }
}

async function withPublicLoop(f, action, beforeLoop) {
  let context, session, pair, loop;
  try {
    context = await f.load(); session = createMainV3Supervisor(context, 'normal', true);
    if (beforeLoop) await beforeLoop({ context, session });
    pair = domainChannelPair(); loop = runOperationalDomainRequests(pair.coordinator, context, session).catch(() => {});
    return await action({ context, session, pair });
  } finally {
    pair?.close(); if (loop) await loop;
    if (session) closeOperationalSupervisorSession(session); context?.close(); await f.close();
  }
}

test('effective FD7 target0018 readset ignores unrelated physical drift and never reserves', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true));
  await withPublicLoop(f, async ({ pair }) => {
    alterUnrelatedEntity(f.mainPath);
    const before = observations(f);
    const result = await requestOperationalDomainOperation(pair.application, request());
    assert.deepEqual(result, { status: 200, result: { found: false } });
    assert.equal(observations(f), before + 1);
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  });
});

test('effective FD7 source0017 keeps full audit before and after observeHead', { skip: !enabled }, async () => {
  let tamperAfter = false, f;
  f = await createMainV3Fixture({ ...options(false), beforeObserveHead() { if (tamperAfter) alterUnrelatedEntity(f.mainPath); } });
  await withPublicLoop(f, async ({ pair }) => {
    const before = observations(f);
    assert.deepEqual(await requestOperationalDomainOperation(pair.application, request()), { status: 200, result: { found: false } });
    assert.equal(observations(f), before + 1);
    tamperAfter = true;
    const failed = await requestOperationalDomainOperation(pair.application, request());
    assert.equal(failed.status, 503);
    assert.deepEqual(Object.keys(failed.result), ['error']);
    assert.equal(observations(f), before + 2, 'second full audit rejects after the observation');
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  });
});

test('effective FD7 target0018 rejects an unpinned schema without fallback', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true));
  await withPublicLoop(f, async ({ pair }) => {
    const db = new DatabaseSync(f.mainPath);
    try { db.exec('CREATE INDEX unexpected_token_index ON jobs(token)'); } finally { db.close(); }
    const before = observations(f);
    const failed = await requestOperationalDomainOperation(pair.application, request());
    assert.equal(failed.status, 503);
    assert.deepEqual(Object.keys(failed.result), ['error']);
    assert.equal(observations(f), before, 'schema refusal precedes authority observation');
  });
});

test('effective FD7 refuses a V2 business schema that is neither source0017 nor target0018', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture({ staging: true, compact: true, runtimeStatus: true, contacts: 1 });
  await withPublicLoop(f, async ({ pair }) => {
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    try {
      const schema = checkpointBusinessCatalogueHashV2(db);
      assert.notEqual(schema, REVISION_IDENTITY_SCHEMA_PINS.source);
      assert.notEqual(schema, REVISION_IDENTITY_SCHEMA_PINS.target);
    } finally { db.close(); }
    const before = observations(f);
    const failed = await requestOperationalDomainOperation(pair.application, request());
    assert.equal(failed.status, 503);
    assert.deepEqual(Object.keys(failed.result), ['error']);
    assert.equal(observations(f), before, 'unsupported V2 schema never reaches observeHead');
  });
});

test('effective FD7 target0018 rejects changed job bytes between the two proofs', { skip: !enabled }, async () => {
  let armed = false, f;
  f = await createMainV3Fixture({ ...options(true), beforeObserveHead() {
    if (!armed) return;
    const db = new DatabaseSync(f.mainPath);
    try {
      const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name='jobs'").all();
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.exec("UPDATE jobs SET html='<p>changed after proof</p>' WHERE id=(SELECT id FROM jobs LIMIT 1)");
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally { db.close(); }
  } });
  await withPublicLoop(f, async ({ pair }) => {
    const db = new DatabaseSync(f.mainPath, { readOnly: true });
    let token;
    try { token = db.prepare('SELECT token FROM jobs').get().token; } finally { db.close(); }
    armed = true;
    const failed = await requestOperationalDomainOperation(pair.application, request(token));
    assert.equal(failed.status, 503);
    assert.deepEqual(Object.keys(failed.result), ['error']);
  }, async ({ context, session }) => {
    const diagnostics = createMainV3Diagnostics(context);
    try {
      for (const step of ['compact-start', 'compact-page', 'compact-activate', 'initial', 'publish'])
        assert.equal((await executeOperationalScheduleTick(context, session, diagnostics.channel, diagnostics.config)).value.step, step);
    } finally { closeProviderDiagnosticsChannel(diagnostics.channel); }
  });
});

test('effective FD7 target0018 latches UNKNOWN and refuses another authority observation', { skip: !enabled }, async () => {
  const f = await createMainV3Fixture(options(true));
  await withPublicLoop(f, async ({ context, pair }) => {
    f.forceUnknownObserveHead();
    assert.equal((await requestOperationalDomainOperation(pair.application, request())).status, 503);
    assert.equal(inspectOperationalPublicTokenLookupRecoveryLatchFixture(context), true);
    const before = observations(f);
    await assert.rejects(requestOperationalDomainOperation(pair.application, request()), /operational domain channel unavailable/);
    assert.equal(observations(f), before);
  });
});

test('effective FD7 target0018 refuses a revoked FD6 session after observeHead', { skip: !enabled }, async () => {
  let revoke = false, session;
  const f = await createMainV3Fixture({ ...options(true), beforeObserveHead() { if (revoke) closeOperationalSupervisorSession(session); } });
  await withPublicLoop(f, async ({ session: held, pair }) => {
    session = held; revoke = true;
    const failed = await requestOperationalDomainOperation(pair.application, request());
    assert.equal(failed.status, 503);
    assert.deepEqual(Object.keys(failed.result), ['error']);
    assert.equal(f.calls.filter(method => method === 'reserve').length, 0);
  });
});
