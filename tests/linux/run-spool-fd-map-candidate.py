#!/usr/bin/env python3
"""Linux-only, closed FD topology probe against the current launcher/profile.

This does not construct a release, authenticate peers or issue a spool scope.
The proposed extra children are probes, not authority/witness services.
"""

import fcntl
import hashlib
import importlib.util
import inspect
import json
import os
from pathlib import Path
import signal
import socket
import stat
import sys
import tempfile
import traceback
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[2]
MAP = ROOT / 'docs/architecture/spool-fd-map-v1-candidate-20261204.json'


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, ROOT / path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def require(value):
    if not value:
        raise RuntimeError('spool FD candidate unavailable')


def refused(callback):
    try:
        callback()
    except RuntimeError:
        return True
    return False


def opened(pid='self'):
    result = set()
    for item in os.listdir(f'/proc/{pid}/fd'):
        if item.isdigit():
            fd = int(item)
            try:
                os.stat(f'/proc/{pid}/fd/{fd}') if pid != 'self' else os.fstat(fd)
            except OSError:
                continue
            result.add(fd)
    return result


def high(fd):
    result = fcntl.fcntl(fd, fcntl.F_DUPFD_CLOEXEC, 64)
    os.close(fd)
    return result


def close_except(allowed):
    for fd in opened():
        if fd not in allowed:
            try:
                os.close(fd)
            except OSError:
                pass
    require(opened() == set(allowed))


def source_policy():
    helpers = {}
    captured = {}
    for kind, python_fd, source_fd, channel_fd, source in (
        ('authority', 24, 25, 23, '/opt/posta/libexec/posta-authority-v2-dispatch-unix-peer.py'),
        ('witness', 26, 27, 24, '/opt/posta/libexec/posta-witness-observe-peer.py'),
    ):
        raw = kind.encode('ascii')
        captured[source] = raw
        helpers[kind] = {
            'parentUnit': 'posta-intake-coordinator.service', 'uid': 21001, 'gid': 22001,
            'argv': [f'/proc/self/fd/{python_fd}', '-I', '-B', f'/proc/self/fd/{source_fd}'],
            'fdSet': sorted((0, 1, 2, channel_fd, python_fd, source_fd)),
            'sourceFd': source_fd, 'source': source,
            'sha256': hashlib.sha256(raw).hexdigest(),
        }
    return helpers, captured


def real_validator_checks(launcher, role, release, candidate):
    require([launcher.FD_SPOOL, launcher.FD_MAIN, launcher.FD_OPERATION_SCOPE] == [3, 4, 6])
    require([launcher.FD_AUTHORITY_V2_CHANNEL, launcher.FD_WITNESS_OBSERVE_CHANNEL,
             launcher.FD_AUTHORITY_V2_ANCHOR_PIN] == [23, 24, 25])
    require(launcher.FD_LAST == 25)
    node = candidate['coordinator']
    require([node['spoolAuthorityChannel'], node['spoolWitnessChannel'], node['spoolAnchorPin']] == [29, 30, 31])
    require(candidate['unassignedFd'] == 28)
    require(len(set(node.values())) == len(node))
    for keys in ((0, 1, 2, 3, 4, 5, 6, 19, 20, 21, 22, 23, 24, 25, 29, 30, 31),
                 (0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 19, 20, 21, 22, 23, 24, 25, 29, 30, 31, 32, 33)):
        require(refused(lambda: launcher._close_unlisted_fds(frozenset(keys))))
    helpers, captured = source_policy()
    require(set(role._validate_helpers(helpers)) == {'authority', 'witness'})
    path = '/opt/posta-supervisor/lib/posta-role-policy-v2.json'
    def release_load(value):
        raw = (json.dumps({'helpers': value}, sort_keys=True, separators=(',', ':')) + '\n').encode('ascii')
        fake = SimpleNamespace(manifest={'rolePolicy': {'path': path, 'sha256': hashlib.sha256(raw).hexdigest()}},
                               captured={path: raw, **captured})
        return release.ReleaseVerifier._load_helper_contracts(fake)
    require(set(release_load(helpers)) == {'authority', 'witness'})
    extra = dict(helpers, spoolAuthority=dict(helpers['authority']))
    require(refused(lambda: role._validate_helpers(extra)))
    require(refused(lambda: release_load(extra)))
    require('_proc_fd_set(main_pid) >= expected_fds' in
            inspect.getsource(role.RoleProfileV2._validate_coordinator_main))
    require('len(cgroup_processes) == 3' in
            inspect.getsource(role.RoleProfileV2.role_identity))
    for helper in candidate['newHelpers'].values():
        require(helper['fdSet'] == sorted(set(helper['fdSet'])))
        require(helper['channelFd'] in helper['fdSet'] and helper['sourceFd'] in helper['fdSet'])
        require(helper['argv'] == [f"/proc/self/fd/{helper['pythonFd']}", '-I', '-B',
                                   f"/proc/self/fd/{helper['sourceFd']}"])
        require(helper['source'].startswith('/opt/posta/libexec/posta-spool-'))
        require(helper['requiresPinnedSourceHash'] is True and helper['installed'] is False)
    require(candidate['requiresVersionedRolePolicyAndRelease'] is True)
    require(candidate['receiverAndWorkerInheritSpoolFds'] == [])
    return {'currentLauncherRejects29to31': True, 'currentRoleRejectsExtraHelper': True,
            'currentReleaseRejectsExtraHelper': True, 'currentNodeFdCheckIsSubset': True,
            'currentCoordinatorProcessCount': 3}


def assert_targets_free(targets):
    require(not (opened() & set(targets)))


def collision_check(source):
    for target in (28, 29, 30, 31):
        pid = os.fork()
        if pid == 0:
            try:
                os.dup2(source, target)
                require(refused(lambda: assert_targets_free((28, 29, 30, 31))))
                os._exit(0)
            except BaseException:
                os._exit(70)
        _, status = os.waitpid(pid, 0)
        require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0)


def launch_probe(name, mapping, action=None):
    pid = os.fork()
    if pid == 0:
        try:
            assert_targets_free(mapping)
            for target, source in mapping.items():
                os.dup2(source, target, inheritable=True)
            close_except({0, 1, 2, *mapping})
            if action is not None:
                action()
            os.kill(os.getpid(), signal.SIGSTOP)
            os._exit(0)
        except BaseException:
            traceback.print_exc()
            os._exit(70)
    return name, pid, set(mapping) | {0, 1, 2}


def probe_topology(candidate):
    with tempfile.TemporaryDirectory(prefix='posta-spool-fd-') as folder:
        pin = Path(folder) / 'spool-anchor'
        pin.write_bytes(b'fixture-only-no-authority\n')
        pin.chmod(0o444)
        main_anchor = Path(folder) / 'main-anchor'
        main_anchor.write_bytes(b'fixture-only-main\n')
        main_anchor.chmod(0o444)
        sources = []
        def regular(path):
            result = high(os.open(path, os.O_RDONLY | os.O_CLOEXEC))
            sources.append(result)
            return result
        def pair():
            a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
            first, second = high(a.detach()), high(b.detach())
            sources.extend((first, second))
            return first, second
        ma_node, ma_helper = pair()
        mw_node, mw_helper = pair()
        sa_node, sa_helper = pair()
        sw_node, sw_helper = pair()
        regular_source = regular('/dev/null')
        python_source = regular('/usr/bin/python3')
        peer_source = regular(__file__)
        spool_pin = regular(pin)
        main_pin = regular(main_anchor)
        optional_socket, optional_peer = pair()
        children = []
        try:
            require(not (opened() & {28, 29, 30, 31, 34, 35, 36, 37}))
            collision_check(regular_source)
            main_authority = {23: ma_helper, 24: python_source, 25: peer_source}
            main_witness = {24: mw_helper, 26: python_source, 27: peer_source}
            spool_authority = {29: sa_helper, 34: python_source, 35: peer_source}
            spool_witness = {30: sw_helper, 36: python_source, 37: peer_source}
            def read_expected(fd, expected):
                require(os.read(fd, 1) == expected)
            children.append(launch_probe('mainAuthority', main_authority, lambda: read_expected(23, b'M')))
            children.append(launch_probe('mainWitness', main_witness, lambda: read_expected(24, b'W')))
            children.append(launch_probe('spoolAuthority', spool_authority, lambda: read_expected(29, b'A')))
            children.append(launch_probe('spoolWitness', spool_witness, lambda: read_expected(30, b'S')))
            base = {3: regular_source, 4: regular_source, 5: regular_source, 6: optional_socket,
                    19: python_source, 20: peer_source, 21: peer_source, 22: peer_source,
                    23: ma_node, 24: mw_node, 25: main_pin,
                    29: sa_node, 30: sw_node, 31: spool_pin}
            def write_channels():
                for fd, value in ((23, b'M'), (24, b'W'), (29, b'A'), (30, b'S')):
                    require(os.write(fd, value) == 1)
                info = os.fstat(31)
                require(stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o444)
            normal_map = dict(base)
            normal_map.update({7: optional_socket, 8: optional_socket, 9: regular_source,
                               32: optional_socket, 33: optional_socket})
            children.append(launch_probe('coordinatorNormal', normal_map, write_channels))
            recovery_map = dict(base)
            recovery_map[9] = regular_source
            children.append(launch_probe('coordinatorRecovery', recovery_map))
            children.append(launch_probe('receiverProbe', {3: optional_socket, 32: optional_socket}))
            children.append(launch_probe('workerProbe', {}))
            for name, pid, expected in children:
                _, status = os.waitpid(pid, os.WUNTRACED)
                if not os.WIFSTOPPED(status):
                    raise RuntimeError(f'probe child failed: {name}, status={status}')
                require(opened(pid) == expected)
                if name.startswith('spool'):
                    require(31 not in expected and not ({23, 24, 25} & expected))
                if name in ('receiverProbe', 'workerProbe'):
                    require(not ({29, 30, 31} & expected))
            for _, pid, _ in children:
                os.kill(pid, signal.SIGCONT)
                _, status = os.waitpid(pid, 0)
                require(os.WIFEXITED(status) and os.WEXITSTATUS(status) == 0)
            # Normal optional 7/8/9/32/33 and recovery 9 only stay disjoint
            # from 29/30/31; FD28 must remain absent in each selected set.
            normal = set(normal_map)
            recovery = set(recovery_map)
            require(not ({28} & (normal | recovery)))
            require({29, 30, 31}.issubset(normal & recovery))
            return {'processesObserved': [name for name, _, _ in children],
                    'normalOptional': [7, 8, 9, 32, 33], 'recoveryOptional': [9],
                    'collisionTargetsRefused': [29, 30, 31],
                    'unassigned28RejectedAtHandoff': True,
                    'socketRoutingObserved': True, 'spoolPinHelperInheritance': False,
                    'probeChildrenGone': True}
        finally:
            for _, pid, _ in children:
                try:
                    os.kill(pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                try:
                    os.waitpid(pid, 0)
                except ChildProcessError:
                    pass
            for fd in sources:
                try:
                    os.close(fd)
                except OSError:
                    pass


def main():
    require(sys.platform == 'linux' and Path('/proc/self/fd').is_dir())
    candidate = json.loads(MAP.read_text(encoding='ascii'))
    require(candidate['protocol'] == 'POSTA_SPOOL_FD_MAP_V1_CANDIDATE')
    launcher = load('posta_fd_launcher', 'scripts/posta_intake_coordinator_openat.py')
    role = load('posta_fd_role', 'scripts/posta_supervisor_role_profile_v2.py')
    release = load('posta_fd_release', 'scripts/posta_supervisor_release_v2.py')
    result = {'fixtureOnly': True, 'grant': False, 'ack': False, 'send': False,
              'authority': False, 'witness': False, 'fence': False,
              **real_validator_checks(launcher, role, release, candidate),
              **probe_topology(candidate)}
    print(json.dumps(result, sort_keys=True))


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        print(f'spool FD candidate unavailable: {type(error).__name__}', file=sys.stderr)
        traceback.print_exc()
        raise SystemExit(1)
