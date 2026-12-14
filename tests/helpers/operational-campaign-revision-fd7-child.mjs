import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {DatabaseSync} from 'node:sqlite';
import {createOperationalApplication} from '../../server/operational-application.mjs';
import {inspectCampaignApproval} from '../../server/campaign-approvals.mjs';
import {operationalScheduleStore} from '../../server/intake/operational-schedule-domain.mjs';
import {closeOperationalDomainChannel, loadOperationalDomainSocketFixture} from '../../server/intake/operational-domain-channel.mjs';
import {runOperationalDomainRequests} from '../../server/intake/operational-domain-coordinator.mjs';
import {closeOperationalSupervisorSession} from '../../server/intake/operational-supervisor-scope.mjs';
import {addApprovedRevisionToMainFixture, createMainV3Fixture, createMainV3Supervisor} from './operational-main-v3-fixture.mjs';

const [role, scenario, dropOperationId] = process.argv.slice(2);
const writing = scenario === 'write' || scenario === 'v4';
const origin = 'http://127.0.0.1';
const session = 'a'.repeat(64);
const channel = loadOperationalDomainSocketFixture(role);

if (role === 'coordinator') {
  let oversizeRevision;
  const main = await createMainV3Fixture({
    staging: true, compact: true, runtimeStatus: true, contacts: scenario === 'inspect-1000' ? 1000 : 2,
    ...(writing ? {reviewedBatchSchema: true, queueControls: true, revisionIdentity: true, revisionReceipts: true} : {}),
    beforeSeal(db) {
      const addSession = db.prepare('INSERT INTO sessions VALUES(?,?,?)');
      const expiry = Date.now() + 600000;
      addSession.run(session, 'actor', expiry);
      if (writing) {
        db.prepare('INSERT INTO tenants VALUES(?,?,?,?)').run('foreign', 'Foreign', 0, '{}');
        const addUser = db.prepare('INSERT INTO users VALUES(?,?,?,?,?)');
        addUser.run('other', 'foreign', 'foreign@example.invalid', 'Other', 'fixture');
        addUser.run('not-owner', 'tenant', 'not-owner@example.invalid', 'Not Owner', 'fixture');
        addSession.run('b'.repeat(64), 'other', expiry);
        addSession.run('c'.repeat(64), 'not-owner', expiry);
        addSession.run('d'.repeat(64), 'actor', Date.now() - 1000);
      } else {
        oversizeRevision = addApprovedRevisionToMainFixture(db, 'oversize', Date.now() - 1000, 'á"📬'.repeat(2400));
      }
    },
  });
  let context, supervisor;
  function selectedRows() {
    const db = new DatabaseSync(main.mainPath, {readOnly: true});
    try {
      const {id} = db.prepare("SELECT id FROM campaign_revisions WHERE tenant='tenant' AND campaign='campaign'").get();
      return {
        inspection: inspectCampaignApproval(operationalScheduleStore(db), {tenant: 'tenant', campaign: 'campaign', revision: id}),
        rows: ['campaign_revisions', 'campaign_approvals', 'jobs', 'posta_freshness_head', 'posta_freshness_log']
          .map(table => db.prepare(`SELECT * FROM ${table}`).all()),
      };
    } finally {
      db.close();
    }
  }
  try {
    context = await main.load();
    supervisor = createMainV3Supervisor(context);
    const expected = selectedRows();
    const loop = runOperationalDomainRequests(channel, context, supervisor).catch(() => {});
    process.stdout.write(`${JSON.stringify({inspection: expected.inspection, oversizeRevision})}\n`);
    await loop;
    if (writing) {
      const db = new DatabaseSync(main.mainPath, {readOnly: true});
      try {
        const count = table => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
        const journal = db.prepare('SELECT operation_id,operation_type FROM posta_freshness_log ORDER BY position').all();
        const receipts = db.prepare('SELECT authority_id,status FROM campaign_revision_receipts ORDER BY finished_at').all();
        assert.deepEqual(receipts.map(row => row.authority_id), journal.map(row => row.operation_id));
        assert.ok(journal.every(row => row.operation_type === 'campaign-revision'));
        assert.equal(count('campaign_revisions'), expected.rows[0].length + 1);
        assert.equal(count('campaign_approvals'), expected.rows[1].length + 1);
        assert.equal(count('jobs'), 0);
        assert.equal(count('campaign_job_approvals'), 0);
        assert.equal(count('campaign_schedule_staged_jobs'), 0);
        assert.deepEqual(receipts.map(row => row.status), [201, 200, 200]);
        assert.deepEqual(main.confirmedOperationCounts(), {schedule: 0, other: 3, total: 3});
        process.stdout.write(`${JSON.stringify({receiptCount: receipts.length, queueAndJobsUnchanged: true})}\n`);
      } finally {
        db.close();
      }
    } else {
      assert.deepEqual(selectedRows(), expected);
      assert.deepEqual(main.confirmedOperationCounts(), {schedule: 0, other: 0, total: 0});
    }
  } finally {
    closeOperationalDomainChannel(channel);
    if (supervisor) closeOperationalSupervisorSession(supervisor);
    context?.close();
    await main.close();
  }
} else {
  let app, dropped = false;
  const server = createServer((request, response) => {
    if (writing && !dropped && request.url === `/api/campaigns/campaign/revision-operations/${dropOperationId}`) {
      const end = response.end;
      response.end = function (...args) {
        if (response.statusCode !== 201) return end.apply(this, args);
        // Drop only the HTTP reply after the connected application received
        // the confirmed MAIN result through FD7.
        dropped = true;
        response.destroy();
        return response;
      };
    }
    app(request, response);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = `${origin}:${server.address().port}`;
  app = createOperationalApplication({channel, appUrl: address});
  process.stdout.write(`${address}\n`);
  process.stdin.resume();
  await once(process.stdin, 'end');
  closeOperationalDomainChannel(channel);
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  if (writing) assert.equal(dropped, true);
}
