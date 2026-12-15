import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {createOperationalApplication} from '../server/operational-application.mjs';
import {runOperationalDomainRequests} from '../server/intake/operational-domain-coordinator.mjs';
import {runOperationalDomainRequestLoop} from '../server/intake/operational-domain-channel.mjs';
import {closeOperationalSupervisorSession} from '../server/intake/operational-supervisor-scope.mjs';
import {operationalScheduleStore} from '../server/intake/operational-schedule-domain.mjs';
import {inspectCampaignApproval} from '../server/campaign-approvals.mjs';
import {run as cli} from '../scripts/campaign-approval-cli.mjs';
import {addApprovedRevisionToMainFixture, createMainV3Fixture, createMainV3Supervisor} from './helpers/operational-main-v3-fixture.mjs';
import {domainChannelPair} from './helpers/domain-channel-pair.mjs';

const linux = {skip: process.platform !== 'linux'};
const session = 'a'.repeat(64);
const foreign = 'b'.repeat(64);
const expired = 'c'.repeat(64);
const expiresDuringObservation = 'd'.repeat(64);
const origin = 'http://127.0.0.1';
const genericError = {error: 'Operação indisponível.'};
const revisionPath = (campaign, revision) => `/api/campaigns/${encodeURIComponent(campaign)}/revisions/${encodeURIComponent(revision)}`;

async function fixture(t, {beforeObserveHead, beforeSeal, mode, extra = false, contacts = 2} = {}) {
  const now = Date.now();
  const cases = {};
  const main = await createMainV3Fixture({
    staging: true, compact: true, runtimeStatus: true, contacts, beforeObserveHead,
    beforeSeal(db) {
      const insertSession = db.prepare('INSERT INTO sessions VALUES(?,?,?)');
      insertSession.run(session, 'actor', now + 86400000);
      insertSession.run(expired, 'actor', now - 60000);
      insertSession.run(expiresDuringObservation, 'actor', now + 60000);
      const active = db.prepare("SELECT id FROM campaign_revisions WHERE campaign='campaign' AND tenant='tenant'").get().id;
      cases.active = active;
      if (extra) {
        cases.expired = addApprovedRevisionToMainFixture(db, 'expired', now - 180000);
        cases.oversize = addApprovedRevisionToMainFixture(db, 'oversize', now - 1000, 'á"'.repeat(680));
        cases.invalidated = addApprovedRevisionToMainFixture(db, 'invalidated', now - 1000);
        db.prepare("UPDATE campaign_revisions SET invalidated_at=?,invalidation_reason='fixture' WHERE id=?").run(new Date(now).toISOString(), cases.invalidated);
        db.prepare("UPDATE campaign_approvals SET invalidated_at=?,invalidation_reason='fixture' WHERE revision=?").run(new Date(now).toISOString(), cases.invalidated);
        db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('foreign', 'Foreign', 0, '{}');
        db.prepare('INSERT INTO users VALUES(?,?,?,?,?)').run('foreign', 'foreign', 'other@example.invalid', 'Other', 'fixture');
        insertSession.run(foreign, 'foreign', now + 86400000);
        db.prepare("INSERT INTO entities SELECT 'foreign-campaign','foreign',kind,data,created FROM entities WHERE id='campaign'").run();
        db.prepare(`INSERT INTO campaign_revisions(id,tenant,campaign,created_by,created_at,version_hash,audience_hash,payload,window_start,window_end)
          SELECT 'foreign-revision','foreign','foreign-campaign','foreign',created_at,version_hash,audience_hash,payload,window_start,window_end
          FROM campaign_revisions WHERE id=?`).run(active);
      }
      beforeSeal?.(db);
    },
  });
  t.after(() => main.close());
  const context = await main.load();
  t.after(() => context.close());
  const supervisor = createMainV3Supervisor(context, mode);
  t.after(() => closeOperationalSupervisorSession(supervisor));
  return {main, context, supervisor, cases, now};
}

async function serve(t, handle) {
  const pair = domainChannelPair();
  const loop = handle(pair).catch(() => {});
  const server = createOperationalApplication({channel: pair.application, appUrl: origin}).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    pair.close();
    await loop;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `${origin}:${server.address().port}`;
  const request = async (path, token = session, method = 'GET') => {
    const headers = {connection: 'close', origin};
    if (token !== null) headers.cookie = `posta_session=${token}`;
    const response = await fetch(new URL(path, base), {method, headers});
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    return {status: response.status, body: await response.json()};
  };
  return {base, request};
}

function readDb(path, callback) {
  const db = new DatabaseSync(path, {readOnly: true});
  try { return callback(db); } finally { db.close(); }
}

function writeDb(path, callback) {
  const db = new DatabaseSync(path);
  try { return callback(db); } finally { db.close(); }
}

const watchedTables = ['campaign_revisions', 'campaign_approvals', 'jobs', 'campaign_job_approvals', 'posta_freshness_head', 'posta_freshness_log'];
function domainRows(path) {
  return readDb(path, db => watchedTables.map(table => db.prepare(`SELECT * FROM ${table}`).all()));
}

test('MAIN inspection preserves CLI parity and scope across 4 KiB frames', linux, async t => {
  const {main, context, supervisor, cases} = await fixture(t, {extra: true});
  const {base, request} = await serve(t, pair => runOperationalDomainRequests(pair.coordinator, context, supervisor));
  const before = domainRows(main.mainPath);
  const path = revisionPath('campaign', cases.active);
  const start = performance.now();
  const inspected = await cli(['inspect', base, 'campaign', cases.active], {session});
  t.diagnostic(`MAIN audited CLI inspection for an audience of 2: ${Math.round(performance.now() - start)} ms`);
  const local = (campaign, revision) => readDb(main.mainPath, db =>
    inspectCampaignApproval(operationalScheduleStore(db), {tenant: 'tenant', campaign, revision}));
  assert.ok(Buffer.byteLength(JSON.stringify(local('oversize', cases.oversize))) < 4096);
  assert.deepEqual(inspected, JSON.parse(JSON.stringify(local('campaign', cases.active))));
  assert.equal(inspected.current, true);
  assert.equal(inspected.windowState, 'active');
  assert.ok(inspected.approval);
  assert.ok(Array.isArray(inspected.content.blocks));
  assert.ok(Array.isArray(inspected.checks));
  assert.doesNotMatch(JSON.stringify(inspected), /person(?:1)?@example\.invalid|audienceEmails/);
  const old = await request(revisionPath('expired', cases.expired));
  assert.equal(old.status, 200);
  assert.equal(old.body.windowState, 'expired');
  assert.equal(old.body.current, true);
  const revoked = await request(revisionPath('invalidated', cases.invalidated));
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.current, false);
  assert.equal(revoked.body.invalidationReason, 'fixture');
  assert.equal(revoked.body.approval.invalidation_reason, 'fixture');
  for (const [target, token, status] of [
    [path, null, 401], [path, expired, 401], [path, foreign, 403],
    [revisionPath('foreign-campaign', 'foreign-revision'), session, 404],
    [revisionPath('foreign-campaign', 'foreign-revision'), foreign, 403],
    [revisionPath('campaign', 'missing'), session, 404],
    [revisionPath('campaign', 'r'.repeat(129)), session, 400],
    [revisionPath('!', cases.active), session, 400],
    [revisionPath('oversize', cases.oversize), foreign, 403],
  ]) assert.equal((await request(target, token)).status, status, target);
  const large = await cli(['inspect', base, 'oversize', cases.oversize], {session});
  assert.deepEqual(large, JSON.parse(JSON.stringify(local('oversize', cases.oversize))));
  assert.deepEqual(await request(path), {status: 200, body: inspected});
  for (const mutationPath of ['/api/campaigns/campaign/revisions', `${path}/approve`, '/api/campaigns/campaign/send']) {
    assert.deepEqual(await request(mutationPath, session, 'POST'), {status: 503, body: genericError});
  }
  assert.equal((await request('/api/campaigns/campaign/send-test',session,'POST')).status,400);
  assert.deepEqual(domainRows(main.mainPath), before);
  assert.deepEqual(main.confirmedOperationCounts(), {schedule: 0, other: 0, total: 0});
});

const measuredContacts = Number(process.env.POSTA_INSPECT_CONTACTS);
test('MAIN inspection measures synthetic audience projection', {
  skip: process.platform !== 'linux' || ![100, 1000].includes(measuredContacts),
}, async t => {
  const count = measuredContacts;
  const text = 'á"📬'.repeat(2400);
  let revision;
  const {context, supervisor} = await fixture(t, {
    contacts: count,
    beforeSeal(db) { revision = addApprovedRevisionToMainFixture(db, 'large', Date.now() - 1000, text); },
  });
  const {base} = await serve(t, pair => runOperationalDomainRequests(pair.coordinator, context, supervisor));
  const start = performance.now();
  const inspected = await cli(['inspect', base, 'large', revision], {session});
  const elapsedMs = Math.round(performance.now() - start);
  const payload = JSON.stringify(inspected);
  assert.equal(inspected.current, true);
  assert.equal(inspected.counts.requested, count);
  assert.equal(inspected.counts.eligible, count);
  assert.equal(inspected.content.blocks[0].content, text);
  assert.doesNotMatch(payload, /person\d*@example\.invalid|audienceEmails/);
  t.diagnostic(`contacts=${count} requested=${inspected.counts.requested} eligible=${inspected.counts.eligible} bytes=${Buffer.byteLength(payload)} query_ms=${elapsedMs}`);
});

test('MAIN inspection distinguishes confirmed ineligibility from parser and configuration failures', linux, async t => {
  for (const [name, seed, status] of [
    ['suppression', db => db.prepare("INSERT INTO suppressions VALUES('tenant','person@example.invalid','2026-01-01')").run(), 200],
    ['malformed campaign', db => {
      db.exec("UPDATE entities SET data=json_set(data,'$.subject',42) WHERE id='campaign'");
    }, 503],
    ['malformed settings', db => db.exec("UPDATE tenants SET settings='null' WHERE id='tenant'"), 503],
  ]) {
    await t.test(name, async st => {
      const {main, context, supervisor, cases} = await fixture(st, {beforeSeal: db => {
        // Preserve the approved revision to exercise recomputation rather
        // than the stored invalidation shortcut. Restore the known catalogue.
        const triggers = db.prepare("SELECT name,sql FROM sqlite_schema WHERE type='trigger' AND tbl_name IN ('entities','tenants','suppressions') AND name LIKE 'approval_%'").all();
        for (const {name: trigger} of triggers) db.exec(`DROP TRIGGER ${trigger}`);
        seed(db);
        for (const {sql} of triggers) db.exec(sql);
      }});
      const {request} = await serve(st, pair => runOperationalDomainRequests(pair.coordinator, context, supervisor));
      const before = domainRows(main.mainPath);
      const response = await request(revisionPath('campaign', cases.active));
      assert.equal(response.status, status);
      if (status === 200) {
        assert.equal(response.body.current, false);
        assert.equal(response.body.invalidatedAt, null);
      } else assert.deepEqual(response.body, genericError);
      assert.deepEqual(domainRows(main.mainPath), before);
    });
  }
});

test('MAIN rechecks authority, catalogue and session around observation', linux, async t => {
  for (const scenario of ['expiry', 'revocation', 'divergent head', 'catalogue drift', 'recovery mode']) {
    await t.test(scenario, async st => {
      let onObservation;
      const {main, context, supervisor, cases, now} = await fixture(st, {
        beforeObserveHead: () => onObservation?.(),
        mode: scenario === 'recovery mode' ? 'recovery' : 'normal',
      });
      const before = domainRows(main.mainPath);
      const {request} = await serve(st, pair => runOperationalDomainRequests(pair.coordinator, context, supervisor));
      if (scenario === 'expiry') onObservation = () => st.mock.method(Date, 'now', () => now + 120000);
      if (scenario === 'revocation') onObservation = () => writeDb(main.mainPath, db => db.prepare('DELETE FROM sessions WHERE token=?').run(session));
      if (scenario === 'divergent head') onObservation = () => main.confirmSyntheticFixtureHead({position: '1', version: '44', commitment: 'f'.repeat(64)});
      if (scenario === 'catalogue drift') onObservation = () => writeDb(main.mainPath, db => db.exec('CREATE TABLE fixture_unexpected(value TEXT)'));
      const response = await request(revisionPath('campaign', cases.active), scenario === 'expiry' ? expiresDuringObservation : session);
      assert.deepEqual(response, {status: scenario === 'expiry' ? 401 : 503, body: genericError});
      assert.deepEqual(domainRows(main.mainPath), before);
    });
  }
});

test('operational adapter rejects incompatible inspect replies without exposing fields', linux, async t => {
  const saved = {NODE_ENV: process.env.NODE_ENV, POSTA_TEST_SLICE: process.env.POSTA_TEST_SLICE};
  process.env.NODE_ENV = 'test';
  process.env.POSTA_TEST_SLICE = '1';
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const {request} = await serve(t, pair => runOperationalDomainRequestLoop(pair.coordinator, () => ({
    inspection: JSON.stringify({recipient: 'fixture@example.invalid'}),
  })));
  assert.deepEqual(await request(revisionPath('campaign', 'revision')), {status: 503, body: genericError});
});
