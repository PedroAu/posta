#!/usr/bin/env python3
"""Render a one-shot, isolated systemd compatibility test. Never contacts AWS."""
import ast
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'scripts/posta_supervisor_release_v2.py'
SERVICE = ROOT / 'infra/aws/candidates/operational-v2/posta-coordinator-supervisor.service'
PROPERTIES = ('UMask=0077', 'NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes',
              'PrivateTmp=yes', 'PrivateDevices=yes', 'KillMode=control-group')
PROBE = '''import ctypes, json, os, platform, signal, socket, sys
signal.alarm(12)

{functions}

def check():
    if not hasattr(os, 'pidfd_open'):
        return 'python_pidfd_unavailable'
    parent, child = socket.socketpair()
    with parent, child:
        child.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
        parent.settimeout(4)
        child.settimeout(5)
        pid = os.fork()
        if pid == 0:
            try:
                parent.close()
                os.dup2(child.fileno(), 3)
                os.setgroups([])
                os.setgid(65534)
                os.setuid(65534)
                child.sendall(b'1')
                child.recv(1)
            finally:
                os._exit(0)
        try:
            pin = os.fstat(child.fileno())
            child.close()
            if parent.recv(1) != b'1':
                return 'child_unavailable'
            handle = os.pidfd_open(pid)
            try:
                duplicate = _duplicate_helper_socket(handle)
                if duplicate < 0:
                    return 'duplication_unavailable'
                with socket.socket(fileno=duplicate) as stream:
                    if (os.path.samestat(pin, os.fstat(duplicate))
                            and os.path.samestat(pin, os.stat('/proc/%d/fd/3' % pid))
                            and stream.family == socket.AF_UNIX
                            and stream.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) == socket.SOCK_STREAM
                            and stream.getsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED) == 1):
                        native = hasattr(ctypes.CDLL(None), 'pidfd_getfd')
                        return 'wrapper_verified' if native else 'syscall_verified'
                    return 'mismatch'
            finally:
                os.close(handle)
        finally:
            parent.close()
            os.waitpid(pid, 0)

try:
    result = check()
except Exception:
    result = 'unavailable'
print(json.dumps(dict(probe=result, units=None, productionReady=False), separators=(',', ':')))
'''


def payload():
    source = SOURCE.read_text()
    selected = [n for n in ast.parse(source).body if isinstance(n, ast.FunctionDef)
                and n.name in ('_fail', '_duplicate_helper_socket')]
    if [n.name for n in selected] != ['_fail', '_duplicate_helper_socket']:
        raise ValueError('missing release verifier')
    code = PROBE.format(functions='\n\n'.join(ast.get_source_segment(source, n) for n in selected))
    compile(code, '<compat>', 'exec')
    return code


def document():
    unit = SERVICE.read_text().splitlines()
    if any(unit.count(prop) != 1 for prop in PROPERTIES):
        raise ValueError('review the supervisor settings')
    command = ('exec /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /usr/bin/timeout 23 '
               '/usr/bin/systemd-run --quiet --wait --pipe --collect '
               '--property=RuntimeMaxSec=15s --property=TimeoutStopSec=3s --property=PrivateNetwork=yes '
               '--property=RestrictAddressFamilies=AF_UNIX ' +
               ' '.join('--property=' + prop for prop in PROPERTIES) +
               " /usr/bin/python3 -I -B - 2>/dev/null <<'POSTA_END'\n" + payload() + 'POSTA_END\n')
    return dict(schemaVersion='2.2', description='Posta isolated supervisor compatibility check on own child only.',
                parameters={}, mainSteps=[dict(name='postaSupervisorCompatibility', action='aws:runShellScript',
                precondition={'StringEquals': ['platformType', 'Linux']},
                inputs=dict(timeoutSeconds='30', runCommand=[command]))])


if __name__ == '__main__':
    content = json.dumps(document(), separators=(',', ':'))
    digest = hashlib.sha256(content.encode()).hexdigest()
    print(json.dumps(dict(Name='PostaSup-'+digest[:16], DocumentType='Command', DocumentFormat='JSON',
                          TargetType='/AWS::EC2::Instance', VersionName='v1-'+digest,
                          Content=content), separators=(',', ':')))
