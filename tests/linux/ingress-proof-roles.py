#!/usr/bin/python3
"""Shared roles of the ingress-proof fixtures (disposable container only).

Seal records, witness state and ledger tip, parameterised by installation and
MAIN identity so the standalone proof runner and the systemd composition use
the same bytes. Fixture helpers only: they never run outside a container.
"""
import json
from pathlib import Path
import shutil
import subprocess
import time
import uuid

WITNESS = 'posta-fixture-witness.service'
WITNESS_USER = 'posta-fixture-witness'
WITNESS_SOCKET = '/run/posta-fixture-witness/witness.sock'
WITNESS_PUBLIC = Path('/run/posta-fixture-witness/public.b64')
WITNESS_STATE = Path('/var/lib/posta-fixture-witness/state.json')
WITNESS_UNIT = ('[Unit]\nDescription=Fixture ingress witness, separate UID\n[Service]\nType=simple\n'
                'User=posta-fixture-witness\nGroup=posta-fixture-witness\n'
                'ExecStart=/usr/bin/python3 -I -B /opt/posta-fixture-witness/witness.py\nRestart=no\n'
                'RuntimeDirectory=posta-fixture-witness\nRuntimeDirectoryMode=0755\nRuntimeDirectoryPreserve=yes\n'
                'StateDirectory=posta-fixture-witness\nStateDirectoryMode=0700\n')


def tip(ledger):
    return ledger.inspect_succession_predecessor()['predecessorSha256']


def seal(proof, installation, main_dev, main_ino, tip_sha256, *, boot, previous=None, local=None, position='0'):
    local = local or str(uuid.uuid4())
    genesis = proof.genesis_digest(installation, local)
    record = {'protocol': proof.PROTOCOL, 'kind': 'seal', 'installationId': installation,
              'generationId': 'gen-sealed', 'epochId': 'epoch-sealed', 'localGeneration': local, 'bootId': boot,
              'supervisorInvocationId': 'b' * 32, 'releaseSha256': 'b' * 64, 'coordinatorInvocationId': None,
              'ledgerTipSha256': tip_sha256, 'mainDev': main_dev, 'mainIno': main_ino, 'spoolDev': None, 'spoolIno': None,
              'noticeTerminal': {'position': position, 'digest': genesis},
              'captureTerminal': {'position': position, 'digest': genesis},
              'coverage': 'complete', 'pending': False, 'receiverSocket': 'inactive',
              'previousRecordSha256': previous}
    return proof.validate_record(record)


def open_after(proof, sealed, tip_sha256):
    """An ``open`` record as the supervisor writes it, chained after ``sealed``."""
    return proof.open_record(installation_id=sealed['installationId'], generation_id=sealed['generationId'],
                             epoch_id=sealed['epochId'], local_generation=sealed['localGeneration'],
                             boot_id=sealed['bootId'], supervisor_invocation_id=sealed['supervisorInvocationId'],
                             release_sha256=sealed['releaseSha256'], ledger_tip_sha256=tip_sha256,
                             main_dev=sealed['mainDev'], main_ino=sealed['mainIno'],
                             previous_record_sha256=proof.record_sha256(sealed))


def witness_state(state, record, revision=7, *, path=WITNESS_STATE, owner=WITNESS_USER):
    path = Path(path)
    path.write_text(json.dumps({'state': state, 'record': record, 'revision': revision}, sort_keys=True))
    shutil.chown(path, owner, owner)


def start_witness():
    import socket
    subprocess.run(['systemctl', 'start', WITNESS], check=True, capture_output=True, text=True, timeout=60)
    for _ in range(200):
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                probe.connect(WITNESS_SOCKET)
                probe.sendall(b'{}\n')
                if b'error' in probe.recv(4096):
                    return WITNESS_PUBLIC.read_text().strip()
        except OSError:
            pass
        time.sleep(.05)
    raise RuntimeError('witness unavailable')
