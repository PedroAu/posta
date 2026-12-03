#!/usr/bin/python3
"""Exercise the real root-owned V2 source capture in a disposable container.

The policy is generated from real container identities and captured artifacts.
This verifies its shape and pins, not running services, authority or recovery.
"""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]


def module(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    value = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(value)
    return value


def main():
    if sys.platform != 'linux' or os.geteuid() != 0 or not Path('/.dockerenv').is_file() or len(sys.argv) != 1:
        raise RuntimeError('disposable root Linux container required')
    entry = module('entry', ROOT / 'scripts/posta-supervisor-operational-v2.py')
    for target in entry.SOURCES:
        path = Path(target)
        name = 'posta_intake_coordinator_openat.py' if path.name == 'posta-intake-coordinator-openat.py' else path.name
        path.parent.mkdir(parents=True, exist_ok=True)
        if name == 'posta-node22-runtime-trust.json':
            path.write_text(json.dumps({'version': 1, 'protocol': 'POSTA_INTAKE_NODE22_RUNTIME_TRUST_V1',
                                        'major': 22, 'sha256': ['a' * 64]},
                                       sort_keys=True, separators=(',', ':')) + '\n')
        else:
            shutil.copyfile(ROOT / 'scripts' / name, path)
        path.chmod(0o444)
    for target in entry.FRAGMENTS:
        path = Path(target)
        group = 'operational-v2' if path.name == 'posta-coordinator-supervisor.service' else 'paired'
        shutil.copyfile(ROOT / 'infra/aws/candidates' / group / path.name, path)
        path.chmod(0o444)
    provision = module('provision', ROOT / 'scripts/prepare-supervisor-integrity.py')
    for index, (user, _script) in enumerate(provision.V2_ROLES.values(), start=22001):
        subprocess.run(['groupadd', '--gid', str(index + 1000), user], check=True)
        subprocess.run(['useradd', '--uid', str(index), '--gid', user,
                        '--no-create-home', '--no-log-init', user], check=True)
    provision.write_manifest(provision.build_v2_policy(), provision.V2_POLICY)
    provision.write_manifest(provision.build_v2_manifest(), provision.V2_OUTPUT)
    manifest, captured = entry.capture_chain()
    assert set(captured) == set(entry.SOURCES) | set(entry.FRAGMENTS) | {entry.POLICY, manifest['interpreter']['path']}
    profile_module = entry._module('fixture_profile', entry.PROFILE, captured[entry.PROFILE])
    profile = profile_module.RoleProfileV2(chain_verifier=entry.capture_chain, ledger=object())
    checked_policy = profile.load_policy()
    assert set(checked_policy['units']) == set(provision.V2_ROLES)
    assert all(helper['gid'] == helper['uid'] + 1000 for helper in checked_policy['helpers'].values())
    source = Path(entry.SOURCES[-1])
    original = source.read_bytes()
    rejected = []
    for case in ('modified-source', 'symlink-source', 'extra-hardlink'):
        try:
            if case == 'modified-source': source.write_bytes(original + b'\n# altered\n')
            elif case == 'symlink-source':
                source.unlink()
                source.symlink_to(ROOT / 'scripts/posta-witness-egress-guard.py')
            else: os.link(source, source.with_suffix('.linked'))
            try: entry.capture_chain()
            except (RuntimeError, OSError): rejected.append(case)
            else: raise AssertionError('unsafe source accepted: ' + case)
        finally:
            if source.is_symlink(): source.unlink()
            source.with_suffix('.linked').unlink(missing_ok=True)
            source.write_bytes(original)
            source.chmod(0o444)
    entry.capture_chain()
    print(json.dumps({'capturedSources': len(entry.SOURCES), 'capturedUnits': len(entry.FRAGMENTS),
                      'rejected': rejected, 'realRootOwnership': True, 'servicesStarted': False,
                      'policyShapeAndPinsVerified': True, 'policyOperational': False,
                      'distinctUidGidVerified': True,
                      'productionReady': False, 'send': False}, sort_keys=True))


if __name__ == '__main__': main()
