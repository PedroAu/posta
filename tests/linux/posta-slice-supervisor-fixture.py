#!/usr/bin/env python3
"""Synthetic supervisor for one disposable systemd container, no admission."""
import importlib.util
import json
import os
import signal
import socket
import sys
import threading
from pathlib import Path

if (sys.platform != 'linux' or os.geteuid() != 0 or not Path('/.dockerenv').exists()
        or Path('/run/posta-paired-fixture-only').read_text() != 'disposable-slice'):
    raise SystemExit('fixture unavailable')
spec = importlib.util.spec_from_file_location('supervisor', '/opt/posta-supervisor/lib/posta-supervisor-bootstrap.py')
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)
stop = threading.Event()
signal.signal(signal.SIGUSR1, lambda *_args: stop.set())
before = supervisor.identity()
result = supervisor.prepare()
if result != {'recorded': True, 'admission': False, 'ack': False} or supervisor.identity() != before:
    raise RuntimeError('fixture unavailable')
address = os.environ.get('NOTIFY_SOCKET', '')
if not address.startswith(('/', '@')):
    raise RuntimeError('fixture unavailable')
with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
    notify.connect('\0' + address[1:] if address.startswith('@') else address)
    notify.sendall(b'READY=1\nSTATUS=fixture dirty record only')
print('fixture-supervisor-recorded', flush=True)
# Heartbeats are emitted by the same thread that monitors the fixture. If it
# stalls or is stopped, systemd, not this process, detects the missed deadline.
for _ in range(30):
    if stop.wait(1):
        break
    with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as notify:
        notify.connect('\0' + address[1:] if address.startswith('@') else address)
        notify.sendall(b'WATCHDOG=1')
else:
    raise RuntimeError('fixture timeout')
# Test-only fixed hierarchy. No caller supplies a path and no record is cleared.
retired = supervisor._retire_generation_slice(before)
if retired is not True:
    raise RuntimeError('fixture did not retire processes')
print(json.dumps({'retired': True, 'admission': False, 'ack': False}), flush=True)
sys.exit(1)
