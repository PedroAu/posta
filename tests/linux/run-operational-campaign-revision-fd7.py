"""Exercise the approval CLI, application and MAIN in separate offline processes."""
import json
import os
from pathlib import Path
import select
import socket
import subprocess
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from urllib.error import HTTPError
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[2]
CHILD = ROOT / 'tests/helpers/operational-campaign-revision-fd7-child.mjs'
ENV = {**os.environ, 'NODE_ENV': 'test', 'POSTA_TEST_SLICE': '1'}


def child(endpoint, role, scenario='inspect', drop_id=''):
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
    return subprocess.Popen(['python3', '-c', launch, str(descriptor), 'node', str(CHILD), role, scenario, drop_id],
                            env=ENV, pass_fds=(descriptor,), stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)


def line(process):
    if not select.select([process.stdout], [], [], 60)[0]:
        raise RuntimeError('FD7 fixture startup timed out')
    result = process.stdout.readline().strip()
    if not result:
        raise RuntimeError('FD7 fixture exited without a startup result')
    return result


def main_inspect():
    left, right = socket.socketpair()
    children = []
    try:
        coordinator = child(left, 'coordinator')
        children.append(coordinator)
        application = child(right, 'application')
        children.append(application)
        left.close()
        right.close()
        info = json.loads(line(coordinator))
        expected = info["inspection"]
        origin = line(application)
        command = ['node', ROOT / 'scripts/campaign-approval-cli.mjs', 'inspect',
                   origin, 'campaign', expected['id']]
        def inspect():
            result = subprocess.run(command, input=json.dumps({'session': 'a' * 64}),
                                    text=True, check=True, capture_output=True, timeout=20)
            return json.loads(result.stdout)

        observed = inspect()
        assert observed == expected
        assert observed['current'] and observed['windowState'] == 'active'
        assert isinstance(observed['checks'], list)
        assert isinstance(observed['content']['blocks'], list)
        oversize = Request(f"{origin}/api/campaigns/oversize/revisions/{info['oversizeRevision']}",
                           headers={'Cookie': 'posta_session=' + 'a' * 64})
        try:
            with urlopen(oversize, timeout=20):
                raise AssertionError('oversized inspection unexpectedly fit')
        except HTTPError as error:
            with error:
                assert error.code == 503
                assert error.headers['Cache-Control'] == 'no-store'
                assert json.load(error) == {'error': 'Operação indisponível.'}
        assert inspect() == observed
        closed = post(origin, f'/api/campaigns/campaign/revision-operations/{uuid4()}',
                      {'action': 'approve', 'revision': expected['id']})
        assert closed == (503, {'error': 'Operação indisponível.'})
        application.communicate(timeout=10)
        coordinator.communicate(timeout=10)
        assert coordinator.returncode == application.returncode == 0
        print(json.dumps({'authenticatedCli': True, 'separateProcesses': True,
                          'socketDescriptor': 7, 'matchesLocalInspection': True,
                          'oversizeReturns503AndKeepsChannelOpen': True,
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
                      data=json.dumps(payload, ensure_ascii=False).encode())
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


if __name__ == '__main__':
    main_inspect()
    main_write()
