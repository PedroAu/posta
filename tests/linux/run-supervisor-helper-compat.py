"""Exercise the real FD3 check without a libc wrapper, on a disposable Linux host."""
import ctypes
import errno
import importlib.util
import os
from pathlib import Path
import signal
import socket
import sys
from types import SimpleNamespace
from unittest.mock import patch


def main():
    if sys.argv[1:] not in (['allowed'], ['denied']):
        raise ValueError('expected allowed or denied')
    allowed = sys.argv[1] == 'allowed'
    root = Path('/run/posta-authority-v2-dispatch')
    if (not Path('/.dockerenv').is_file() or os.geteuid() != 0
            or not any(line.split()[1:3] == [str(root), 'tmpfs'] for line in Path('/proc/mounts').read_text().splitlines())
            or any(root.iterdir()) or Path('/proc/net/route').read_text().splitlines()[1:]
            or any(p.parent.name != 'lo' and int(p.read_text(), 16) & 1 for p in Path('/sys/class/net').glob('*/flags'))):
        raise RuntimeError('requires offline Docker and an empty private runtime directory')
    path = Path(__file__).resolve().parents[2] / 'scripts/posta_supervisor_release_v2.py'
    spec = importlib.util.spec_from_file_location('release', path)
    release = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(release)
    # Hide only the convenience wrapper. Keep the actual libc syscall and
    # leave the kernel's normal permissions and all socket checks intact.
    library = SimpleNamespace(syscall=ctypes.CDLL(None, use_errno=True).syscall)
    address = release._HELPER_PEERS['authority']
    if Path(address).parent != root:
        raise RuntimeError('unexpected socket directory')
    signal.alarm(12)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.settimeout(4)
        listener.bind(address)
        listener.listen(1)
        pid = os.fork()
        if pid == 0:
            try:
                listener.close()
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as helper:
                    helper.settimeout(6)
                    helper.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
                    helper.connect(address)
                    os.dup2(helper.fileno(), 3)
                    os.setgroups([])
                    os.setgid(65534)
                    os.setuid(65534)
                    helper.sendall(b'1')
                    if helper.recv(1) == b'2':
                        os._exit(0)
            finally:
                os._exit(1)
        try:
            connection, _ = listener.accept()
            with connection, patch.object(release.ctypes, 'CDLL', return_value=library):
                connection.settimeout(4)
                if connection.recv(1) != b'1':
                    raise RuntimeError('child not ready')
                info = os.stat(f'/proc/{pid}/fd/3') if allowed else None
                ctypes.set_errno(0)
                try:
                    release.ReleaseVerifier._check_peer_socket('authority', pid, info)
                except RuntimeError:
                    if allowed or ctypes.get_errno() not in (errno.EPERM, errno.EACCES):
                        raise
                else:
                    if not allowed:
                        raise RuntimeError('expected denial')
                connection.sendall(b'2')
        finally:
            _, status = os.waitpid(pid, 0)
            os.unlink(address)
        if status:
            raise RuntimeError('child failed')
    print('FD3 native syscall verified, expected result =', sys.argv[1])


if __name__ == '__main__':
    main()
