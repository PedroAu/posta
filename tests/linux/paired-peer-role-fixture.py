#!/usr/bin/python3
"""Disposable systemd role fixture: synthetic bytes only, no database or SES."""
import os
import signal
import socket
import sys

if os.environ.get('NODE_ENV') != 'test' or len(sys.argv) != 2:
    raise SystemExit('fixture unavailable')
role = sys.argv[1]
if role == 'coordinator':
    intake = socket.socket(fileno=int(os.environ['POSTA_INTAKE_CHANNEL_FD']))
    worker = socket.socket(fileno=int(os.environ['POSTA_WORKER_CHANNEL_FD']))
    intake.settimeout(5); worker.settimeout(5)
    intake.sendall(b'R'); worker.sendall(b'W')
    if intake.recv(1) != b'r' or worker.recv(1) != b'w': raise RuntimeError('fixture channel failed')
    os.write(int(os.environ['POSTA_NOTIFY_FD']), b'READY=1\nSTATUS=synthetic peers only')
    print('fixture-coordinator-ready', flush=True)
elif role == 'receiver':
    channel = socket.socket(fileno=int(os.environ['POSTA_INTAKE_CHANNEL_FD']))
    channel.settimeout(5)
    if channel.recv(1) != b'R': raise RuntimeError('fixture channel failed')
    channel.sendall(b'r')
    os.write(int(os.environ['POSTA_NOTIFY_FD']), b'READY=1\nSTATUS=synthetic receiver only')
    print('fixture-receiver-ready', flush=True)
elif role == 'worker':
    channel = socket.socket(fileno=int(os.environ['POSTA_WORKER_CHANNEL_FD']))
    channel.settimeout(5)
    if channel.recv(1) != b'W': raise RuntimeError('fixture channel failed')
    channel.sendall(b'w')
    print('fixture-worker-ready', flush=True)
else:
    raise RuntimeError('fixture role unavailable')
signal.pause()
