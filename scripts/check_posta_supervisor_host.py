"""Bounded compatibility check. Only its own temporary child is inspected."""
import ctypes
import json
import os
import signal
import socket
import subprocess

UNITS = ('posta.service', 'posta-coordinator-supervisor.service', 'posta-intake-coordinator.service',
         'posta-application.service', 'posta-provider-diagnostics.service', 'posta-owner-ses.service')


def child_socket_check():
    # Do not accept a PID, path or descriptor from the caller. The test
    # runs on a private pair, never on any running Posta process.
    if not hasattr(os, 'pidfd_open'):
        return 'python_pidfd_unavailable'
    libc = ctypes.CDLL(None, use_errno=True)
    if not hasattr(libc, 'pidfd_getfd'):
        return 'libc_pidfd_unavailable'
    parent, child = socket.socketpair()
    with parent, child:
        child.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        parent.settimeout(3)
        child.settimeout(4)
        pid = os.fork()
        if pid == 0:
            try:
                parent.close()
                os.setgroups([])
                os.setgid(65534)
                os.setuid(65534)
                child.sendall(b'1')
                child.recv(1)
            finally:
                os._exit(0)
        try:
            number = child.fileno()
            pin = os.fstat(number)
            child.close()
            if parent.recv(1) != b'1':
                return 'child_unavailable'
            pidfd = os.pidfd_open(pid)
            try:
                duplicate = libc.pidfd_getfd(pidfd, number, 0)
                if duplicate < 0:
                    return 'duplication_unavailable'
                with socket.socket(fileno=duplicate) as stream:
                    if (os.path.samestat(pin, os.fstat(duplicate)) and stream.family == socket.AF_UNIX
                            and stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
                            and stream.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1):
                        return 'verified'
                    return 'mismatch'
            finally:
                os.close(pidfd)
        finally:
            parent.close()
            os.waitpid(pid, 0)


def units():
    result = subprocess.run(['/usr/bin/systemctl', '--system', 'show', '--all', '--no-pager',
                             '--property=Id,LoadState,ActiveState', *UNITS],
                            capture_output=True, text=True, timeout=4,
                            env={'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
    states = {}
    for block in result.stdout.strip().split('\n\n'):
        values = dict(line.split('=', 1) for line in block.splitlines())
        if (len(block.splitlines()) != 3 or set(values) != {'Id', 'LoadState', 'ActiveState'}
                or values['Id'] not in UNITS or values['Id'] in states
                or values['LoadState'] not in ('loaded', 'not-found', 'masked', 'error', 'bad-setting')
                or values['ActiveState'] not in ('active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading')):
            return None
        states[values['Id']] = [values['LoadState'], values['ActiveState']]
    return states if set(states) == set(UNITS) else None


if __name__ == '__main__':
    signal.alarm(14)
    report = {'probe': 'unavailable', 'units': None, 'productionReady': False}
    try:
        report['probe'] = child_socket_check()
    except Exception:
        pass
    try:
        report['units'] = units()
    except Exception:
        pass
    print(json.dumps(report, separators=(',', ':')))
