"""Disposable V4 test backend. Never part of an installed coordinator release."""
from contextlib import ExitStack
import importlib.util
import json
import os
from pathlib import Path
import time

ROOT = Path('/workspace')
ENTRY = ROOT / 'tests/main-checkpoint-receipt-migration-materializer.test.mjs'
NODE = '/fixture-deps/node'


def main():
    spec = importlib.util.spec_from_file_location('activation', ROOT / 'scripts/posta-activated-e2-systemd-fixture.py')
    profile = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(profile)
    base = profile.load(profile.HELPERS[0])
    base.unit, base.launcher = profile.unit, profile.launcher
    role, path = base.role_identity(__file__)
    deadline = time.monotonic() + 40
    invocation = os.environ['INVOCATION_ID']
    profile.require(role == 'coordinator' and base.service_identity(profile.unit(role), os.getpid(), deadline) == invocation)
    with ExitStack() as stack:
        credentials = os.open(path, base.DIR)
        stack.callback(os.close, credentials)

        def read(name):
            return base.raw_file(credentials, name, base.UIDS[role], 0o400, 65536)

        raw = read('activation-pair')
        pair = base.canonical(raw)
        sha = base.sha(raw)
        binding = pair['roles'][role]
        profile.require(base.canonical(read('activation-pin')) ==
                        dict(protocol='POSTA_ACTIVATED_E2_PIN_V1', pairSha256=sha)
                        and pair['protocol'] == 'POSTA_ACTIVATED_E2_PAIR_V1' and pair['revisionFixture'] is True
                        and pair['helpers'] == profile.helper_pins() and base.digest(pair['generation'])
                        and pair['sourceSha256'] == base.sha(read('revision-source'))
                        and binding['unit'] == profile.unit(role)
                        and binding['unitSha256'] == base.sha((base.UNIT_ROOT / profile.unit(role)).read_bytes())
                        and binding['launcherSha256'] == base.sha(Path(__file__).read_bytes())
                        and binding['testSha256'] == base.sha(ENTRY.read_bytes())
                        and binding['nodeSha256'] == base.sha(Path(NODE).read_bytes()))
        peer = profile.load(profile.HELPERS[2])
        stream, remote, _ = base.connect(role, sha, peer, stack, deadline, None)
        peer.check_pinned_peer(remote, deadline)
        if stream.fileno() == 7:
            os.set_inheritable(7, True)
        else:
            os.dup2(stream.fileno(), 7, inheritable=True)
        source = os.open('/run/posta-closed-e2-service-controls/revision-source.sqlite', base.FILE)
        config = os.open('revision-source', base.FILE, dir_fd=credentials)
        for fd in (source, config):
            os.set_inheritable(fd, True)
        plan = dict(pair['plan'], readOnlyLease=True, dropApprovalAck=False)
        env = dict(PATH='/fixture-deps:/usr/bin:/bin', NODE_ENV='test', POSTA_TEST_SLICE='1',
                   POSTA_TEST_SERVICE_0018_SOURCE_FD=str(source), POSTA_TEST_SERVICE_0018_CONFIG_FD=str(config),
                   POSTA_FD7_V4_TEST=json.dumps(plan), INVOCATION_ID=invocation, SYSTEMD_EXEC_PID=str(os.getpid()))
        os.execve(NODE, [NODE, '--test', '--experimental-test-isolation=none',
                         '--test-name-pattern=^same-generation E2 review and approval over literal FD7$', str(ENTRY)], env)


if __name__ == '__main__':
    main()
