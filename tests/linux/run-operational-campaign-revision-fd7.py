"""Exercise the approval CLI, application and MAIN in separate offline processes."""
import json
import hashlib
from contextlib import closing
import os
from pathlib import Path
import select
import socket
import sqlite3
import sys
import subprocess
from time import monotonic
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
CHILD = ROOT / 'tests/helpers/operational-campaign-revision-fd7-child.mjs'
RECEIPT_TEST = ROOT / 'tests/main-checkpoint-receipt-migration-materializer.test.mjs'
ENV = {**os.environ, 'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}


def child(endpoint, role, scenario='inspect', drop_id='', v4=None):
    endpoint.setblocking(False)
    descriptor = endpoint.fileno()
    # Map FD7 in the selected process. The harness may already be using
    # descriptor 7 for another child's pipe or the other socket endpoint.
    launch = '''
import os
import sys

source = int(sys.argv[1])
if source != 7:
    os.dup2(source, 7, inheritable=True)
    os.close(source)
os.execvpe('node', sys.argv[2:], os.environ)
'''
    args = ['node', str(CHILD), role, scenario, drop_id]
    env = ENV
    if v4 is not None and role == 'coordinator':
        args = ['node', '--test', '--test-isolation=none',
                '--test-name-pattern=^same-generation E2 review and approval over literal FD7$', str(RECEIPT_TEST)]
        env = {**ENV, 'POSTA_FD7_V4_TEST': json.dumps(v4)}
    return subprocess.Popen(['python3', '-c', launch, str(descriptor), *args],
                            env=env, pass_fds=(descriptor,), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)


def line(process, startup_seconds=60):
    if not select.select([process.stdout], [], [], startup_seconds)[0]:
        raise RuntimeError('FD7 fixture startup timed out')
    result = process.stdout.readline().strip()
    if not result:
        raise RuntimeError('FD7 fixture exited without a startup result')
    return result


def main_inspect(*, scaled=False):
    left, right = socket.socketpair()
    children = []
    try:
        coordinator = child(left, 'coordinator', 'inspect-1000' if scaled else 'inspect')
        children.append(coordinator)
        application = child(right, 'application')
        children.append(application)
        left.close()
        right.close()
        # Only the offline SQLite seed and V2 migration need extra setup time.
        # All GETs keep the original 20-second bound.
        info = json.loads(line(coordinator, 360 if scaled else 60))
        expected = info["inspection"]
        origin = line(application)
        command = ['node', ROOT / 'scripts/campaign-approval-cli.mjs', 'inspect',
                   origin, 'campaign', expected['id']]
        def inspect():
            result = subprocess.run(command, input=json.dumps({'session': 'a' * 64}),
                                    text=True, check=True, capture_output=True, timeout=20)
            return json.loads(result.stdout)

        started = monotonic()
        observed = inspect()
        first_ms = round((monotonic() - started) * 1000)
        assert observed == expected
        assert observed['current'] and observed['windowState'] == 'active'
        assert isinstance(observed['checks'], list)
        assert isinstance(observed['content']['blocks'], list)
        oversize = Request(f"{origin}/api/campaigns/oversize/revisions/{info['oversizeRevision']}",
                           headers={'Cookie': 'posta_session=' + 'a' * 64})
        started = monotonic()
        with urlopen(oversize, timeout=20) as response:
            assert response.status == 200 and response.headers['Cache-Control'] == 'no-store'
            large = json.load(response)
            assert large['id'] == info['oversizeRevision'] and large['current']
            assert large['content']['blocks'][0]['content'] == 'á"📬' * 2400
            assert 'audienceEmails' not in large['content']
            assert large['counts']['requested'] == large['counts']['eligible'] == (1000 if scaled else 2)
        large_ms = round((monotonic() - started) * 1000)
        started = monotonic()
        assert inspect() == observed
        replay_ms = round((monotonic() - started) * 1000)
        closed = post(origin, f'/api/campaigns/campaign/revision-operations/{uuid4()}',
                      {'action': 'approve', 'revision': expected['id']})
        assert closed == (503, {'error': 'Operação indisponível.'})
        application.communicate(timeout=10)
        coordinator.communicate(timeout=10)
        assert coordinator.returncode == application.returncode == 0
        print(json.dumps({'authenticatedCli': True, 'separateProcesses': True,
                          'contacts': large['counts']['requested'], 'getMs': [first_ms, large_ms, replay_ms],
                          'socketDescriptor': 7, 'matchesLocalInspection': True,
                          'largeInspectionReassembledAndChannelReusable': True,
                          'approvalAndJobRowsUnchanged': True}), flush=True)
    finally:
        left.close()
        right.close()
        for process in children:
            if process.poll() is None:
                process.kill()
                process.communicate(timeout=10)


def post(origin, path, payload, session='a' * 64):
    headers = {'Origin': origin, 'Content-Type': 'application/json'}
    if session is not None:
        headers['Cookie'] = 'posta_session=' + session
    request = Request(f'{origin}{path}', method='POST', headers=headers,
                      data=payload if isinstance(payload, bytes) else json.dumps(payload, ensure_ascii=False).encode())
    try:
        with urlopen(request, timeout=45) as response:
            assert response.headers['Cache-Control'] == 'no-store'
            return response.status, json.load(response)
    except HTTPError as error:
        with error:
            assert error.headers['Cache-Control'] == 'no-store'
            return error.code, json.load(error)


def main_write():
    left, right = socket.socketpair()
    children = []
    drop_id = str(uuid4())
    try:
        coordinator = child(left, 'coordinator', 'write', drop_id)
        children.append(coordinator)
        application = child(right, 'application', 'write', drop_id)
        children.append(application)
        left.close()
        right.close()
        line(coordinator)
        origin = line(application)
        now = datetime.now(timezone.utc)
        # Repeating quote/backslash at the supported Unicode length expands
        # twice in the original FD7 JSON encoding. The wire reply omits it.
        purpose = ('"' + chr(92)) * 500
        review = {
            'action': 'review', 'purpose': purpose,
            'windowStart': (now + timedelta(minutes=2)).isoformat(timespec='milliseconds'),
            'windowEnd': (now + timedelta(hours=1)).isoformat(timespec='milliseconds'),
        }
        base = '/api/campaigns/campaign'
        revision_path = f'{base}/revision-operations/{drop_id}'
        review_cli = ['node', ROOT / 'scripts/campaign-approval-cli.mjs', 'review',
                      origin, 'campaign', '--operation', drop_id]
        input_value = {'session': 'a' * 64, **review}

        assert post(origin, revision_path, review, None)[0] == 401
        assert post(origin, revision_path, review, 'd' * 64)[0] == 401
        assert post(origin, revision_path, review, 'b' * 64)[0] == 403
        assert post(origin, revision_path, review, 'c' * 64)[0] == 403
        assert post(origin, f'{base}/revision-operations/bad', review)[0] == 400
        assert post(origin, revision_path, {**review, 'tenant': 'foreign'})[0] == 400
        for legacy in [f'{base}/revisions', f'{base}/revisions/fixture/approve', f'{base}/send-test', f'{base}/send']:
            assert post(origin, legacy, review)[0] == 503

        lost = subprocess.run(review_cli, input=json.dumps(input_value), text=True, capture_output=True, timeout=55)
        assert lost.returncode == 1 and not lost.stdout
        assert 'Resultado incerto' in lost.stderr and 'mesmo --operation' in lost.stderr
        assert purpose not in lost.stderr
        retry = subprocess.run(review_cli, input=json.dumps(input_value), text=True, check=True, capture_output=True, timeout=55)
        reviewed = json.loads(retry.stdout)
        assert reviewed['window']['purpose'] == purpose
        assert post(origin, revision_path, review) == (201, reviewed)

        mismatch = post(origin, revision_path, {**review, 'purpose': 'Outra finalidade'})
        assert mismatch == (409, {'error': 'Chave vinculada a outro pedido.', 'reason': 'request_conflict'})
        assert post(origin, revision_path, {'action': 'approve', 'revision': reviewed['id']}) == mismatch
        assert post(origin, revision_path, review, 'b' * 64)[0] == 403

        approval = {'action': 'approve', 'revision': reviewed['id']}
        approve_id = str(uuid4())
        status, approved = post(origin, f'{base}/revision-operations/{approve_id}', approval)
        assert status == 200 and approved['revision'] == reviewed['id'] and approved['idempotent'] is False
        approve_cli = ['node', ROOT / 'scripts/campaign-approval-cli.mjs', 'approve',
                       origin, 'campaign', reviewed['id'], '--operation', approve_id]
        replay = subprocess.run(approve_cli, input=json.dumps({'session': 'a' * 64}), text=True,
                                check=True, capture_output=True, timeout=55)
        assert json.loads(replay.stdout) == approved
        assert post(origin, f'{base}/revision-operations/{uuid4()}', approval) == (200, {**approved, 'idempotent': True})

        application.communicate(timeout=10)
        stdout, _ = coordinator.communicate(timeout=10)
        assert coordinator.returncode == application.returncode == 0
        assert json.loads(stdout) == {'receiptCount': 3, 'queueAndJobsUnchanged': True}
        print(json.dumps({'authenticatedWrites': True, 'separateProcesses': True, 'socketDescriptor': 7,
                          'responseDroppedAfterConfirmation': True, 'reviewReplayStatus': 201,
                          'approvalReplayStatus': 200, 'preservedPurposeLength': 1000,
                          'differentRequestRejected': True, 'legacyAndSendRoutesClosed': True}), flush=True)
    finally:
        left.close()
        right.close()
        for process in children:
            if process.poll() is None:
                process.kill()
                process.communicate(timeout=10)


def main_v4(escaped=False, drop_approval_ack=False, read_only_lease=False):
    left, right = socket.socketpair()
    children = []
    review_id, approve_id = str(uuid4()), str(uuid4())
    now = datetime.now(timezone.utc)
    purpose = ('"' + chr(92)) * 500 if escaped else 'Capacitação da equipe'
    review = {'action': 'review', 'purpose': purpose,
              'windowStart': (now + timedelta(minutes=2)).isoformat(timespec='milliseconds'),
              'windowEnd': (now + timedelta(hours=1)).isoformat(timespec='milliseconds')}
    plan = {'reviewId': review_id, 'approveId': approve_id, 'review': review, 'dropApprovalAck': drop_approval_ack,
            'readOnlyLease': read_only_lease}
    owner, foreign, alternate, expired, refreshed = (value * 64 for value in 'abcde')
    base = '/api/campaigns/campaign'
    review_path = f'{base}/revision-operations/{review_id}'
    approve_path = f'{base}/revision-operations/{approve_id}'
    try:
        coordinator = child(left, 'coordinator', 'v4', review_id, plan)
        children.append(coordinator)
        application = child(right, 'application', 'v4', review_id, plan)
        children.append(application)
        left.close()
        right.close()
        ready = line(coordinator)
        assert ready.startswith('FD7-V4-READY '), ready
        prepared = json.loads(ready.removeprefix('FD7-V4-READY '))
        assert prepared['activation'] == ('V3' if read_only_lease else 'V2')
        database = Path(prepared['path'])
        origin = line(application)

        def cli(command, session, *arguments, payload=None, check=True):
            return subprocess.run(['node', ROOT / 'scripts/campaign-approval-cli.mjs', command, origin,
                                   'campaign', *arguments], input=json.dumps({'session': session, **(payload or {})}),
                                  text=True, check=check, capture_output=True, timeout=55)

        def sqlite_snapshot():
            with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db:
                head = db.execute('SELECT position,version,commitment,snapshot FROM posta_freshness_head').fetchone()
                journal = db.execute('SELECT position,operation_id,prior_commitment,commitment FROM posta_freshness_log ORDER BY length(position),position').fetchall()
                receipts = db.execute('SELECT action,operation_id,authority_id,status,revision_id,approval_id FROM campaign_revision_receipts ORDER BY action DESC').fetchall()
                jobs = db.execute('SELECT count(*) FROM jobs').fetchone()[0]
            return head, journal, receipts, jobs, hashlib.sha256(database.read_bytes()).hexdigest()

        def inspect_http(revision, session):
            request = Request(origin + f'{base}/revisions/{revision}', headers={'Cookie': f'posta_session={session}'})
            try:
                with urlopen(request, timeout=40) as response:
                    return response.status, json.load(response)
            except HTTPError as error:
                with error:
                    return error.code, json.load(error)

        before = sqlite_snapshot()
        with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True)) as db:
            seeded = db.execute('SELECT s.user,u.tenant FROM sessions s JOIN users u ON u.id=s.user WHERE s.token=?',
                                (foreign,)).fetchone()
        assert seeded == ('foreign-owner', 'foreign'), seeded
        assert post(origin, review_path, review, None)[0] == 401
        assert post(origin, review_path, review, expired)[0] == 401
        foreign_reply = post(origin, review_path, review, foreign)
        assert foreign_reply[0] == 403, foreign_reply
        assert post(origin, review_path, review, alternate)[0] == 403
        assert post(origin, review_path, {**review, 'tenant': 'foreign'}, owner)[0] == 400
        duplicate = b'{"purpose":"outra",' + json.dumps(review, ensure_ascii=False).encode()[1:]
        assert post(origin, review_path, duplicate, owner)[0] == 400
        assert post(origin, review_path, review, owner + '; posta_session=' + foreign)[0] == 400
        assert post(origin, approve_path, {'action': 'approve', 'revision': 'premature'}, owner)[0] == 400
        mismatch = {'error': 'Chave vinculada a outro pedido.', 'reason': 'request_conflict'}
        assert post(origin, review_path, {**review, 'purpose': 'Outro pedido'}, owner) == (409, mismatch)
        assert sqlite_snapshot() == before
        lost = cli('review', owner, '--operation', review_id, payload=review, check=False)
        assert lost.returncode == 1 and not lost.stdout and 'Resultado incerto' in lost.stderr
        reviewed = json.loads(cli('review', refreshed, '--operation', review_id, payload=review).stdout)
        assert reviewed['window']['purpose'] == purpose
        revision = reviewed['id']
        after_review = sqlite_snapshot()
        assert int(after_review[0][0]) == int(before[0][0]) + 1
        assert after_review[2] == [('review', review_id, after_review[1][-1][1], 201, revision, None)]
        inspected = json.loads(cli('inspect', refreshed, revision).stdout)
        assert inspected['id'] == revision and inspected['approval'] is None
        assert inspected['window']['purpose'] == purpose
        assert sqlite_snapshot() == after_review
        assert post(origin, review_path, {**review, 'purpose': 'Outro pedido'}, refreshed) == (409, mismatch)
        assert post(origin, review_path, {**review, 'purpose': 'Outro pedido'}, foreign)[0] == 403
        approval = {'action': 'approve', 'revision': revision}
        assert post(origin, approve_path, approval, expired)[0] == 401
        assert post(origin, approve_path, approval, alternate)[0] == 403
        assert post(origin, approve_path, {**approval, 'revision': 'caller-selected'}, refreshed) == (409, mismatch)
        assert sqlite_snapshot() == after_review
        status, approved = post(origin, approve_path, approval, refreshed)
        if drop_approval_ack:
            assert (status, approved) == (503, {'error': 'Operação indisponível.'})
            assert post(origin, approve_path, approval, owner) == (503, approved)
            assert post(origin, f'{base}/revision-operations/{uuid4()}', approval, owner) == (503, approved)
            application.communicate(timeout=15)
            coordinator_stdout, _ = coordinator.communicate(timeout=15)
            assert application.returncode == coordinator.returncode == 0, coordinator_stdout
            assert 'FD7-V4-ACK-LOSS head2 persisted, lane closed' in coordinator_stdout
            print(json.dumps({'scenario': 'v4-ro-lease-ack-loss' if read_only_lease else 'v4-ack-loss',
                              'activation': prepared['activation'], 'indeterminate503': True,
                              'head2Persisted': True, 'closedLane': True, 'zeroJobs': True}), flush=True)
            return
        assert status == 200, ('approval HTTP status', status)
        assert approved['revision'] == revision and approved['idempotent'] is False
        after_approval = sqlite_snapshot()
        assert int(after_approval[0][0]) == int(after_review[0][0]) + 1
        assert after_approval[1][-1][2] == after_review[0][2]
        assert after_approval[2] == after_review[2] + [('approve', approve_id, after_approval[1][-1][1], 200, revision, approved['id'])]
        assert after_approval[3] == before[3] == 0
        inspection = json.loads(cli('inspect', owner, revision).stdout)
        assert inspection['approval']['id'] == approved['id']
        assert inspection['window']['purpose'] == purpose
        assert inspect_http(revision, foreign)[0] == 403
        assert inspect_http(revision, expired)[0] == 401
        assert post(origin, approve_path, approval, expired)[0] == 401
        assert json.loads(cli('approve', owner, revision, '--operation', approve_id).stdout) == approved
        assert post(origin, review_path, review, refreshed) == (201, reviewed)
        assert post(origin, f'{base}/revision-operations/{uuid4()}', approval, refreshed)[0] == 400
        assert post(origin, f'{base}/send', {}, owner)[0] == 503
        assert sqlite_snapshot() == after_approval
        application.communicate(timeout=15)
        coordinator_stdout, _ = coordinator.communicate(timeout=15)
        assert application.returncode == coordinator.returncode == 0, coordinator_stdout
        print(json.dumps({'scenario': 'v4-ro-lease' if read_only_lease else 'v4-escaped' if escaped else 'v4',
                          'activation': prepared['activation'],
                          'twoReceipts': True, 'originalFD7': True, 'currentCookieWrites': True,
                          'readOnlyReplays': True, 'zeroJobs': True}), flush=True)
    finally:
        left.close()
        right.close()
        for process in children:
            if process.poll() is None:
                process.kill()
                process.communicate(timeout=10)


if __name__ == '__main__':
    if sys.argv[1:] == ['inspect-1000']:
        main_inspect(scaled=True)
    elif sys.argv[1:] in (['v4'], ['v4-escaped'], ['v4-ack-loss'], ['v4-ro-lease'], ['v4-ro-lease-ack-loss']):
        main_v4(escaped=sys.argv[1] == 'v4-escaped', drop_approval_ack=sys.argv[1].endswith('-ack-loss'),
                read_only_lease=sys.argv[1].startswith('v4-ro-lease'))
    else:
        main_inspect()
        main_write()
