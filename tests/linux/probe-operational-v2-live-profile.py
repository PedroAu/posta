"""Observe the pinned V2 role set from outside the disposable systemd slice."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import time


ENTRY = Path('/opt/posta-supervisor/lib/posta-supervisor-operational-v2.py')
COORDINATOR = 'posta-intake-coordinator.service'


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def population(profile):
    root = Path(profile.generation_slice_path)
    require({item.name for item in root.iterdir() if item.is_dir()} == set(profile.allowed_generation_units),
            'unexpected role cgroups')
    return {unit: frozenset(map(int, (root / unit / 'cgroup.procs').read_text().split()))
            for unit in profile.allowed_generation_units}


def starts(groups):
    return {pid: Path(f'/proc/{pid}/stat').read_bytes().rsplit(b')', 1)[1].split()[19].decode('ascii')
            for group in groups.values() for pid in group}


def probe(profile, manifest):
    policy = profile.load_policy()
    require(manifest['policyVersion'] == 6 and profile.policy_digest == manifest['rolePolicy']['sha256'],
            'unexpected role policy')
    groups = population(profile)
    initial = starts(groups)
    require(len(groups) == 6 and len(groups[COORDINATOR]) == 3 and len(initial) == 8,
            'expected six roles including the coordinator and two helpers')
    expected = {}
    roles = {}
    for unit, pids in groups.items():
        identity = profile.role_identity(unit, cgroup_processes=pids, policy=policy)
        require(identity and identity[0] == unit and identity[4] == pids, 'role not converged')
        _, main, invocation, cgroup, _ = identity
        expected[unit] = {'pids': pids, 'cgroup': cgroup}
        roles[unit] = {'main': main, 'invocation': invocation,
                       'processes': [[pid, initial[pid]] for pid in sorted(pids)]}
    require(profile.verify_host(expected) is True, 'role population drifted')
    main = roles[COORDINATOR]['main']
    helpers = {}
    for kind, spec in policy['helpers'].items():
        argv = [item.encode() for item in spec['argv']]
        matches = [pid for pid in groups[COORDINATOR] - {main}
                   if Path(f'/proc/{pid}/cmdline').read_bytes().split(b'\0')[:-1] == argv]
        require(len(matches) == 1, 'helper argv mismatch')
        helpers[kind] = matches[0]
    require(set(helpers) == {'authority', 'witness'} and len(set(helpers.values())) == 2,
            'helper identity mismatch')
    require(groups == population(profile) and initial == starts(groups), 'process changed during verification')
    require(profile.verify_chain()[0] == manifest, 'capture changed during verification')
    return {'profile': profile.profile, 'policyVersion': manifest['policyVersion'], 'roles': roles,
            'helpers': helpers, 'policySha256': profile.policy_digest,
            'manifestSha256': hashlib.sha256(ENTRY.with_name('posta-supervisor-v2-integrity.json').read_bytes()).hexdigest()}


def main():
    require(os.geteuid() == 0 and Path('/.dockerenv').is_file()
            and os.environ.get('POSTA_SYSTEMD_CHECKPOINT_V4_FIXTURE') == '1', 'disposable fixture required')
    # Type=simple can be active while the launcher still opens the peers.
    # Wait only for the loopback listener. Never retry an identity failure.
    os.nice(10)
    deadline = time.monotonic() + 8
    while not any(row[1] == f'0100007F:{4311:04X}' and row[3] == '0A'
                  for row in map(str.split, Path('/proc/net/tcp').read_text().splitlines()[1:])):
        require(time.monotonic() < deadline, 'application listener unavailable')
        time.sleep(.05)
    spec = importlib.util.spec_from_file_location('installed_supervisor', ENTRY)
    entry = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(entry)
    _, profile, manifest = entry.load_runtime()
    try:
        print(json.dumps(probe(profile, manifest), sort_keys=True))
    finally:
        for verifier in (profile.release_verifier, profile.application_verifier, profile.diagnostics_verifier):
            verifier.close()


if __name__ == '__main__':
    main()
