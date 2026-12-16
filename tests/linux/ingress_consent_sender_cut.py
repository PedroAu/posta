"""Closed Linux fixture. Revoke a specific anonymous Unix sender across dup()."""
import json
import os
import socket
import stat
import sys

# Linux UAPI asm-generic/socket.h. Python 3.11 lacks the symbolic constant.
SO_COOKIE = getattr(socket, 'SO_COOKIE', 57)


def pin_sender(sender):
    info = os.fstat(sender.fileno())
    if (sys.platform != 'linux' or not stat.S_ISSOCK(info.st_mode)
            or sender.family != socket.AF_UNIX
            or sender.getsockopt(socket.SOL_SOCKET, socket.SO_TYPE) != socket.SOCK_SEQPACKET
            or sender.getsockname() or sender.getpeername()):
        raise ValueError('anonymous seqpacket pair required')
    cookie = sender.getsockopt(socket.SOL_SOCKET, SO_COOKIE, 8)
    if len(cookie) != 8 or cookie == bytes(8):
        raise ValueError('kernel socket identity unavailable')
    return {'device': str(info.st_dev), 'inode': str(info.st_ino), 'cookie': cookie.hex()}


def cut_sender(sender, pin):
    if pin_sender(sender) != pin:
        return False
    # Operates on the live open socket including in-flight SCM_RIGHTS copies.
    # Closing only this descriptor would leave all other copies writable.
    sender.shutdown(socket.SHUT_WR)
    return pin_sender(sender) == pin


if __name__ == '__main__':
    if os.environ.get('NODE_ENV') != 'test' or len(sys.argv) != 2:
        raise SystemExit(1)
    with socket.socket(fileno=3) as endpoint:
        if not cut_sender(endpoint, json.loads(sys.argv[1])):
            raise SystemExit(1)
