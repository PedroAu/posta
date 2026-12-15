#!/usr/bin/env python3
"""Offline domain + real FD8/FD34 proof. Run with python3 -I -B from the checkout."""
from datetime import datetime, timezone
import importlib.util
import json
import os
import re
from pathlib import Path
import socket
import sys

HERE = Path(__file__).resolve()
SPEC = importlib.util.spec_from_file_location('pinned', HERE.with_name('run-owner-ses-pinned-coordinator.py'))
PINNED = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PINNED)
SYSTEMD = PINNED.SYSTEMD
FIXTURE = PINNED.FIXTURE
PINNED.HERE = HERE
MARKER = 'approved synthetic revision, one prepared attempt, accepted once, replay refused'


def diagnostic(peer):
    """A single synthetic observer response over a local socket, never a provider client."""
    peer.settimeout(12)
    with peer.makefile('rb') as stream:
        request = json.loads(stream.readline(1025))
    FIXTURE.require(request.get('operation') == 'refresh' and request.get('sequence') == 1,
                    'unexpected diagnostic request')
    path = Path(os.environ['CREDENTIALS_DIRECTORY']) / 'posta-owner-ses-config'
    config = json.loads(path.read_bytes())['diagnostics']
    FIXTURE.require(config.pop('protocol') == 'POSTA_PROVIDER_DIAGNOSTICS_CONFIG_V2'
                    and config['ownerEmail'] == 'owner@example.invalid' and not config['sendEnabled']
                    and config['testEnabled'], 'unexpected service configuration')
    request['diagnostic'] = dict(configuration=config, ready=False, testReady=True, remaining=1,
                                 maxSendRate=1, reason='observed',
                                 checkedAt=datetime.now(timezone.utc).isoformat(timespec='milliseconds')
                                 .replace('+00:00', 'Z'))
    peer.sendall(FIXTURE.encoded(request))


def coordinator():
    FIXTURE.require(Path('/.dockerenv').is_file() and os.getresuid() == (FIXTURE.COORDINATOR_UID,) * 3
                    and not Path('/proc/net/route').read_text().splitlines()[1:], 'isolated coordinator required')
    local, peer = socket.socketpair()
    pid = os.fork()
    if not pid:
        local.close()
        with peer:
            diagnostic(peer)
        os._exit(0)
    peer.close()
    local.setblocking(False)
    if local.fileno() == 8:
        os.set_inheritable(local.detach(), True)
    else:
        os.dup2(local.fileno(), 8, inheritable=True)
        local.close()
    # Only change the synthetic coordinator workload. The pinned endpoint,
    # sealed SDK simulation, service units and their checks stay unchanged.
    FIXTURE.fixture_javascript = lambda: (
        "import {writeSync} from 'node:fs';"
        "await import('./tests/linux/owner-ses-approved.mjs');"
        f"writeSync(1,'{MARKER}\\nreceipt');")
    PINNED.coordinator()


def audited_sender():
    source = FIXTURE.fixture_javascript()
    marker = "calls.push('ses');"
    FIXTURE.require(source.count(marker) == 1, 'SDK fixture changed')
    proof = r"""
      const {Content:{Simple},EmailTags} = command.input;
      const tag = name => EmailTags.find(t => t.Name === name).Value;
      const sent = [tag('posta_job'),tag('posta_attempt'),Simple.Subject.Data,Simple.Body.Html.Data];
      writeSync(1,'\nproof=' + createHash('sha256').update(JSON.stringify(sent)).digest('hex') + '\n');
    """
    return "import {createHash} from 'node:crypto';\n" + source.replace(marker, marker + proof)


def fingerprint(name, unit):
    entries = SYSTEMD.journal(name, unit)
    matches = [value for value in entries if re.fullmatch(r'proof=[a-f0-9]{64}', value or '')]
    FIXTURE.require(len(matches) == 1, 'expected exactly one proof in ' + unit)
    return matches[0]


def exercise(name):
    PINNED.run_accepted(name)
    FIXTURE.require(SYSTEMD.journal(name, FIXTURE.COORDINATOR).count(MARKER) == 1, 'missing domain proof')
    FIXTURE.require(fingerprint(name, FIXTURE.COORDINATOR) == fingerprint(name, FIXTURE.SENDER),
                    'the SDK command does not match the prepared job and attempt')
    print(MARKER + ', SDK payload matched')


if __name__ == '__main__':
    if sys.argv[1:] == ['--coordinator']:
        coordinator()
    elif sys.argv[1:] == ['--prepare']:
        PINNED.prepare()
    elif sys.argv[1:] == ['--audit-sender']:
        SYSTEMD.audit_sender()
    elif len(sys.argv) == 1:
        sender = audited_sender()
        FIXTURE.fixture_javascript = lambda: sender
        SYSTEMD.HERE = HERE
        SYSTEMD.exercise = exercise
        SYSTEMD.outer()
    else:
        raise SystemExit(2)
