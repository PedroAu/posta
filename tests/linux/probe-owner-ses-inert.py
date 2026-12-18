#!/usr/bin/python3
"""Policy 11 (lote E1) in-container probe of the INERT owner SES sender.

Run as root inside the composition fixture. It inspects the live sender and
never writes to its FD34: the duplicated descriptor is used read-only for
SO_PEERCRED and FIONREAD, then closed. No network, AWS or SES is touched.
"""
import ctypes
import fcntl
import json
import os
import socket
import stat
import struct
import sys
import termios

SYS_PIDFD_OPEN = 434
SYS_PIDFD_GETFD = 438


def _syscall(number, *args):
    libc = ctypes.CDLL(None, use_errno=True)
    libc.syscall.restype = ctypes.c_long
    value = libc.syscall(ctypes.c_long(number), *(ctypes.c_long(arg) for arg in args))
    if value < 0:
        raise OSError(ctypes.get_errno(), 'syscall failed')
    return value


def _fd34_identity(pid):
    info = os.stat(f'/proc/{pid}/fd/34')
    if not stat.S_ISSOCK(info.st_mode):
        raise RuntimeError('sender FD34 is not a socket')
    return info.st_dev, info.st_ino


def main():
    sender, supervisor = int(sys.argv[1]), int(sys.argv[2])
    identity = _fd34_identity(sender)
    descriptors = []
    for name in os.listdir(f'/proc/{sender}/fd'):
        try:
            info = os.stat(f'/proc/{sender}/fd/{name}')
        except FileNotFoundError:
            continue
        if stat.S_ISSOCK(info.st_mode) and (info.st_dev, info.st_ino) == identity:
            descriptors.append(int(name))
    descriptors.sort()
    pidfd = _syscall(SYS_PIDFD_OPEN, sender, 0)
    try:
        duplicate = _syscall(SYS_PIDFD_GETFD, pidfd, 34, 0)
    finally:
        os.close(pidfd)
    try:
        peer = socket.socket(fileno=os.dup(duplicate))
        try:
            creator = struct.unpack('3i', peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i')))
        finally:
            peer.detach()
        pending = struct.unpack('i', fcntl.ioctl(duplicate, termios.FIONREAD, b'\0\0\0\0'))[0]
    finally:
        os.close(duplicate)
    # The sender's own network namespace (PrivateNetwork=yes): no IPv4 route,
    # IPv6 routes only on loopback. The kernel may add its down fallback tunnel
    # devices (gre0, sit0, ...) to every new namespace; they carry no route.
    with open(f'/proc/{sender}/net/dev', encoding='ascii') as stream:
        interfaces = sorted(line.split(':', 1)[0].strip() for line in stream.readlines()[2:])
    with open(f'/proc/{sender}/net/route', encoding='ascii') as stream:
        ipv4_routes = len(stream.readlines()[1:])
    try:
        with open(f'/proc/{sender}/net/ipv6_route', encoding='ascii') as stream:
            ipv6_devices = sorted({line.split()[-1] for line in stream if line.strip()})
    except FileNotFoundError:
        ipv6_devices = []
    own_netns = os.stat(f'/proc/{sender}/ns/net').st_ino != os.stat(f'/proc/{supervisor}/ns/net').st_ino
    with open(f'/proc/{sender}/status', encoding='ascii') as stream:
        status = {line.split(':', 1)[0]: line.split(':', 1)[1].strip() for line in stream}
    with open(f'/proc/{sender}/cmdline', 'rb') as stream:
        argv = stream.read().split(b'\0')
    credentials = '/run/credentials/posta-owner-ses.service'
    names = sorted(os.listdir(credentials)) if os.path.isdir(credentials) else []
    print(json.dumps({
        'senderPid': sender,
        'node': argv[0] == b'/proc/self/fd/19',
        'fd34PeerIsSupervisor': creator == (supervisor, 0, 0),
        'fd34Pending': pending,
        'fd34Descriptors': descriptors,
        'interfaces': interfaces,
        'privateNetns': own_netns,
        'ipv4Routes': ipv4_routes,
        'ipv6RouteDevices': ipv6_devices,
        # RestrictAddressFamilies=AF_UNIX is a seccomp filter (mode 2). Node only
        # runs after the launcher's own AF_INET/AF_INET6 refusal check passed.
        'seccompFilter': status.get('Seccomp') == '2' and status.get('NoNewPrivs') == '1',
        'inetRefused': argv[0] == b'/proc/self/fd/19',
        'sesCredential': names != ['posta-coordinator-launcher-sha256', 'posta-owner-ses-pair-peer-sha256',
                                   'posta-owner-ses-release-selection'],
        'credentialNames': names,
        'send': False,
    }, sort_keys=True))


if __name__ == '__main__':
    main()
