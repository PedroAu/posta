"""Selected application with private systemd V4 test coordinator, never a production writer."""
from datetime import datetime, timedelta, timezone
import importlib.util
import json
import os
from pathlib import Path
import sys
import time
from uuid import uuid4

spec = importlib.util.spec_from_file_location('pair', Path(__file__).with_name('probe-activated-e2-pair.py'))
pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pair)
observer, require, run = pair.observer, pair.require, pair.run
checks = pair.load('tests/linux/verify-selected-revision.py')
output = pair.AUTH / 'revision-test-output'


def prepared():
    deadline = time.monotonic() + 50
    while time.monotonic() < deadline:
        if output.exists():
            matches = [line for line in output.read_text().splitlines(keepends=True)
                       if line.startswith('FD7-V4-READY ') and line.endswith('\n')]
            if matches:
                require(len(matches) == 1, 'duplicate coordinator readiness')
                data = json.loads(matches[0].split(' ', 1)[1])
                path = Path(data['path'])
                require(data['activation'] == 'V3' and path.is_relative_to(pair.service.BASE) and '..' not in path.parts,
                        'invalid V4 database')
                return path
        for unit in map(pair.profile.unit, pair.base.UIDS):
            require(run('systemctl', 'is-active', unit, check=False).stdout.strip() in ('activating', 'active'),
                    'early exit ' + unit)
        time.sleep(.15)
    raise RuntimeError('V4 test backend timeout')


def seal_source(plan):
    os.environ['POSTA_TEST_REVISION_PLAN'] = json.dumps(plan)
    try:
        with pair.service.produce() as (donor, pipe, _):
            record = pair.service.read_wire(pipe)
            pin = record['donor']
            source = Path(pin['path']).read_bytes()
            require(pair.base.sha(source) == pin['sha256'], 'donor drift')
            donor.communicate(b'\n', timeout=15)
            require(donor.returncode == 0, 'donor did not seal')
    finally:
        del os.environ['POSTA_TEST_REVISION_PLAN']
    target = pair.service.CONTROL / 'revision-source.sqlite'
    pair.service.protected_file(target, source, 0o444)
    info = target.stat()
    pin.update(path=str(target), dev=str(info.st_dev), ino=str(info.st_ino), uid=str(info.st_uid),
               gid=str(info.st_gid), mode=str(info.st_mode), nlink=str(info.st_nlink), size=str(info.st_size),
               mtimeNs=str(info.st_mtime_ns), ctimeNs=str(info.st_ctime_ns))
    pair.service.protected_file(pair.AUTH / 'revision-source.json', pair.encode(record), 0o400)


def main():
    require(sys.argv[1:] == [] and os.geteuid() == 0 and Path('/.dockerenv').is_file()
            and Path('/proc/1/comm').read_text().strip() == 'systemd', 'private systemd required')
    pair.service.setup()
    now = datetime.now(timezone.utc)
    plan = dict(reviewId=str(uuid4()), approveId=str(uuid4()), review=dict(
        action='review', purpose='Capacitação da equipe',
        windowStart=(now + timedelta(minutes=2)).isoformat(timespec='milliseconds'),
        windowEnd=(now + timedelta(hours=1)).isoformat(timespec='milliseconds')))
    seal_source(plan)
    declaration, sha = pair.stage(None, False, False, revision_plan=plan)
    coordinator, application = map(pair.profile.unit, ('coordinator', 'application'))
    try:
        run('systemctl', 'start', coordinator, application)
        path = prepared()
        state, proc, pid = observer.state_for(coordinator)
        require(os.path.samefile(proc / 'exe', '/fixture-deps/node') and
                observer.digest(Path(state['FragmentPath'])) == declaration['roles']['coordinator']['unitSha256'],
                'fixture backend changed')
        ready = observer.wait_event(pair.events, 'application',
            lambda item: item.get('protocol') == 'POSTA_CLOSED_E2_HTTP_READY_V1', 'application readiness')
        app = observer.role_observation('application', declaration, sha, None, pair.events, ready)
        require(observer.socket_peer(pid, 7) == (app['pid'], app['uid'], app['uid']) and
                observer.socket_peer(app['pid'], 7) == (pid, pair.service.ID, pair.service.ID),
                'FD7 peers differ')
        database = path
        require(os.path.samefile(database, proc / 'root' / path.relative_to('/')), 'unexpected MAIN mount')
        before = checks.capture(database)
        result = checks.verify(app['pid'], ready['origin'], plan, before)
        audit = checks.audit(database, before, plan, result)
        require(observer.state_for(coordinator)[2] == pid and
                observer.role_observation('application', declaration, sha, None, pair.events, ready) == app,
                'pair changed during requests')
        run('systemctl', 'stop', application)
        deadline = time.monotonic() + 12
        while run('systemctl', 'is-active', coordinator, check=False).stdout.strip() == 'active':
            require(time.monotonic() < deadline, 'test backend did not close')
            time.sleep(.1)
        require(run('systemctl', 'show', '-p', 'Result', '--value', coordinator).stdout.strip() == 'success'
                and 'same-generation E2 review and approval over literal FD7' in output.read_text(),
                'fixture coordinator assertions failed')
        print(json.dumps(dict(fixtureOnly=True, selectedApplication=True, coordinator='V4 test harness',
                              peerCredentials=True, http=result, sqlite=audit, awsUsed=False, sendPermitted=False)))
    except BaseException:
        for unit in (coordinator, application):
            journal = run('journalctl', '--no-pager', '-o', 'cat', '-u', unit, '-n', '16', check=False)
            print('\n'.join(line[:180] for line in journal.stdout.splitlines()), file=sys.stderr)
        if output.exists():
            print('\n'.join(line[:160] for line in output.read_text().splitlines()
                            if line.strip().startswith(('at ', 'Error:', 'TypeError:', 'AssertionError:', 'error:'))
                            or 'file:///workspace/' in line)[:1200],
                  file=sys.stderr)
        raise
    finally:
        run('systemctl', 'stop', application, coordinator, check=False)


if __name__ == '__main__':
    main()
