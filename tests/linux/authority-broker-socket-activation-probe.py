#!/usr/bin/python3
"""Observe the real peer of a systemd-created AF_UNIX listener.

This fixture never sends a frame.  It reports only PID/UID/GID metadata so the
test can prove whether SO_PEERCRED identifies the service or PID1/root.
"""

import json
import os
import socket
import stat
import struct
import sys


def main():
    if len(sys.argv) != 3 or os.environ.get("POSTA_AUTHORITY_BROKER_SOCKET_PROBE") != "1":
        raise RuntimeError("socket activation probe unavailable")
    path = sys.argv[1]
    expected_owner = int(sys.argv[2])
    edge = os.lstat(path)
    if not stat.S_ISSOCK(edge.st_mode) or edge.st_uid != expected_owner or stat.S_IMODE(edge.st_mode) != 0o660:
        raise RuntimeError("socket activation probe unavailable")
    connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        connection.settimeout(1.0)
        connection.connect(path)
        raw = connection.getsockopt(
            socket.SOL_SOCKET,
            socket.SO_PEERCRED,
            struct.calcsize("3i"),
        )
        pid, uid, gid = struct.unpack("3i", raw)
        sys.stdout.write(json.dumps({"pid": pid, "uid": uid, "gid": gid}, sort_keys=True, separators=(",", ":")) + "\n")
    finally:
        connection.close()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
