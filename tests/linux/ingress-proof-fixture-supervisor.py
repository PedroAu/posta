#!/usr/bin/python3
"""Disposable-container supervisor entry for the ingress proof systemd fixture.

Installed at the fixed V2 entry path so the real peer attestation applies.
It executes the hash-pinned bootstrap, ledger, preauthorization, ingress
proof and FD32 broker bytes of one selected release (current or previous).
Only the MAIN checkpoint material and the role profile are fixture stand-ins.
No network, AWS, receiver, coordinator or sender process is started.
"""
import hashlib
import json
import os
from pathlib import Path
import signal
import socket
import sys
import time
import types
import uuid

LIB = '/opt/posta-supervisor/lib/'
MANIFEST = LIB + 'fixture-manifest.json'
EVIDENCE = '/run/posta-fixture/evidence.jsonl'
VARIANT = '/etc/posta-fixture/variant'
INSTALLATION = 'installation-fixture'
MAIN_DEV, MAIN_INO = '64768', '131074'


def evidence(**value):
    with open(EVIDENCE, 'a', encoding='ascii') as stream:
        stream.write(json.dumps({'monotonic': time.monotonic(), **value}, sort_keys=True) + '\n')


def main():
    manifest_raw = Path(MANIFEST).read_bytes()
    manifest = json.loads(manifest_raw)
    variant = Path(VARIANT).read_text(encoding='ascii').strip()
    if variant not in ('current', 'previous'):
        raise RuntimeError('fixture variant unavailable')

    def load(name, relative):
        raw = Path(LIB + relative).read_bytes()
        if hashlib.sha256(raw).hexdigest() != manifest['modules'][relative]:
            raise RuntimeError('fixture module pin mismatch')
        module = types.ModuleType(name)
        module.__file__ = LIB + relative
        exec(compile(raw, LIB + relative, 'exec'), module.__dict__)
        return module

    bootstrap = load('fixture_bootstrap', variant + '/posta-supervisor-bootstrap.py')
    ledger = load('fixture_ledger', variant + '/posta_generation_ledger.py')
    adapter = load('fixture_preauthorization', variant + '/posta_main_checkpoint_preauthorization.py')
    pair_module = load('fixture_ingress_pair', variant + '/posta_supervisor_ingress_pair.py')
    evidence(event='start', variant=variant, pid=os.getpid())

    class Material:
        """Stand-in for MAIN checkpoint material; the ledger lineage is real."""

        def __init__(self, profile, before):
            self.predecessor = ledger.inspect_succession_predecessor()
            tip = self.predecessor['predecessorSha256']
            directory = ledger._open_state_dir()
            try:
                files, chain_tip, _, _ = ledger._recovery_chain_at(directory, 0)
            finally:
                os.close(directory)
            if chain_tip != tip:
                raise RuntimeError('fixture lineage changed')
            latest = next((json.loads(raw) for name, (raw, _) in files.items()
                           if name.endswith('.claim.json') and hashlib.sha256(raw).hexdigest() == tip), None)
            previous = (latest['request']['generationId'], latest['request']['epochId']) if latest else ('gen-genesis', 'epoch-genesis')
            token = uuid.uuid4().hex[:12]
            self.request = {
                'version': 1, 'protocol': 'POSTA_SUPERVISOR_SUCCESSION_REQUEST_V1', 'requestId': str(uuid.uuid4()),
                'predecessorSha256': tip, 'installationId': INSTALLATION, 'storeId': 'main',
                'generationId': 'gen-' + token, 'epochId': 'epoch-' + token, 'mainDev': MAIN_DEV, 'mainIno': MAIN_INO,
                'mainAnchorSha256': 'a' * 64, 'releaseSelectionSha256': 'b' * 64, 'authorityAnchorSha256': 'c' * 64,
                'selectionSha256': 'd' * 64, 'migrationSealSha256': 'e' * 64, 'handoverSha256': 'f' * 64,
                'finalizationEvidenceSha256': '1' * 64, 'policyVersion': '9',
                'predecessorGenerationId': previous[0], 'predecessorEpochId': previous[1],
                'recoveryClaimSha256': self.predecessor['recoveryClaimSha256'],
                'recoveryResultSha256': self.predecessor['recoveryResultSha256']}
            self.request_raw = ledger._canonical(self.request)
            ledger.validate_succession_request(self.request_raw)
            self.bindings = {'bootId': before[0], 'supervisorInvocation': before[1], 'predecessorSha256': tip,
                             'selectionSha256': 'd' * 64, 'mainAnchorSha256': 'a' * 64,
                             'supervisorManifestSha256': hashlib.sha256(manifest_raw).hexdigest(),
                             'handoverSha256': 'f' * 64,
                             'head': {'position': '0', 'version': '1', 'commitment': '2' * 64, 'snapshot': '3' * 64}}

        def check(self):
            if Path(MANIFEST).read_bytes() != manifest_raw:
                raise RuntimeError('fixture manifest changed')
            return True

        def check_predecessor(self):
            self.check()
            if ledger.inspect_succession_predecessor() != self.predecessor:
                raise RuntimeError('fixture predecessor changed')
            return True

        def close(self):
            return None

    adapter.SuccessionMaterial = Material

    class RecordingPair(pair_module.SupervisorIngressPair):
        def __init__(self, **options):
            evidence(event='ingress-pair-create')
            super().__init__(**options)
            evidence(event='ingress-pair', exists=os.path.exists(pair_module.SOCKET))

    profile = types.SimpleNamespace(
        succession_adapter=adapter, succession_manifest=manifest, ledger=ledger,
        allowed_generation_units=(), configured_generation_units=('posta-receiver.service',),
        generation_slice_path='/sys/fs/cgroup/system.slice/system-posta.slice',
        load_policy=lambda payload=None: {'units': {}, 'artifacts': {}, 'fragments': {}}, policy_digest=None,
        verify_host=lambda expected, proc_root=None, user_lookup=None: True,
        release_verifier=types.SimpleNamespace(requires_checkpoint_succession=lambda: True),
        ingress_pair_class=RecordingPair, ingress_policy_version=7, recovery_request_bytes=None,
        receiver_verifier=types.SimpleNamespace(verify_receiver_process=lambda *_a, **_k: False),
        certificate_pair_class=None, operation_scope_server_class=None)
    if variant == 'current':
        profile.ingress_proof = load('fixture_ingress_proof', 'current/posta_ingress_proof.py')
        profile.ingress_witness = dict(manifest['ingressWitness'])

    address = os.environ['NOTIFY_SOCKET']
    target = '\0' + address[1:] if address.startswith('@') else address

    def notify(message):
        if message not in ('READY=1\nSTATUS=authority and application admission remain closed', 'WATCHDOG=1'):
            raise RuntimeError('unexpected notification')
        if message.startswith('READY=1'):
            evidence(event='ready', pairExists=os.path.exists(pair_module.SOCKET))
        else:
            evidence(event='watchdog')
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as channel:
            channel.settimeout(1)
            channel.connect(target)
            return channel.send(message.encode('ascii')) == len(message)

    class Stop:
        requested = False

        def set(self, *_):
            self.requested = True

        def is_set(self):
            return self.requested

        def wait(self, seconds):
            if not self.requested:
                time.sleep(seconds)
            return self.requested

    stop = Stop()
    signal.signal(signal.SIGTERM, stop.set)
    result = bootstrap.supervise_allowlisted(stop, notify, profile=profile)
    evidence(event='result', result=result)
    if result != {'stopped': True, 'admission': False, 'ack': False, 'send': False}:
        raise RuntimeError('unexpected result')


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        chain, current = [], error
        for _ in range(4):
            if current is None:
                break
            chain.append(type(current).__name__ + ': ' + str(current))
            current = current.__cause__ or current.__context__
        evidence(event='error', chain=chain)
        sys.exit(1)
