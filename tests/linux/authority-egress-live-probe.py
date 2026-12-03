#!/usr/bin/python3
"""Synthetic listeners and UID-scoped probes for the isolated egress fixture."""

import argparse
import selectors
import signal
import socket
import sys
import time
from pathlib import Path


ENDPOINTS = (
    ("8.8.8.8", 443),
    ("1.1.1.1", 443),
    ("8.8.8.8", 444),
    ("10.10.10.10", 443),
    ("169.254.169.254", 443),
)


def serve(ready):
    selector = selectors.DefaultSelector()
    listeners = []
    for host, port in ENDPOINTS:
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind((host, port))
        listener.listen(16)
        listener.setblocking(False)
        selector.register(listener, selectors.EVENT_READ, "listener")
        listeners.append(listener)
    connections = set()
    stopped = False

    def stop(*_):
        nonlocal stopped
        stopped = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    ready.write_text("ready\n", encoding="ascii")
    try:
        while not stopped:
            for key, _ in selector.select(0.2):
                if key.data == "listener":
                    connection, _ = key.fileobj.accept()
                    connection.setblocking(False)
                    selector.register(connection, selectors.EVENT_READ, "connection")
                    connections.add(connection)
                    continue
                connection = key.fileobj
                try:
                    payload = connection.recv(64)
                    if payload == b"posta-egress-live\n":
                        connection.sendall(b"posta-egress-live\n")
                        continue
                except (BlockingIOError, OSError):
                    pass
                try:
                    selector.unregister(connection)
                except KeyError:
                    pass
                connections.discard(connection)
                connection.close()
    finally:
        for connection in connections:
            connection.close()
        for listener in listeners:
            listener.close()
        selector.close()


def probe(host, port, expected):
    stream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    stream.settimeout(0.8)
    connected = False
    try:
        stream.connect((host, port))
        stream.sendall(b"posta-egress-live\n")
        connected = stream.recv(64) == b"posta-egress-live\n"
    except (TimeoutError, OSError):
        connected = False
    finally:
        stream.close()
    if (expected == "allow") != connected:
        raise RuntimeError("authority egress live probe mismatch")


def hold(host, port, ready, proceed, result):
    stream = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    stream.settimeout(1.0)
    try:
        stream.connect((host, port))
        stream.sendall(b"posta-egress-live\n")
        if stream.recv(64) != b"posta-egress-live\n":
            raise RuntimeError("authority egress live hold unavailable")
        ready.write_text("ready\n", encoding="ascii")
        deadline = time.monotonic() + 40
        while not proceed.exists() and time.monotonic() < deadline:
            time.sleep(0.02)
        if not proceed.exists():
            raise RuntimeError("authority egress live hold unavailable")
        denied = False
        try:
            stream.sendall(b"posta-egress-live\n")
            denied = stream.recv(64) != b"posta-egress-live\n"
        except (TimeoutError, OSError):
            denied = True
        if not denied:
            raise RuntimeError("authority egress live hold remained permitted")
        result.write_text("denied\n", encoding="ascii")
    finally:
        stream.close()


def main():
    parser = argparse.ArgumentParser()
    subparsers = parser.add_subparsers(dest="mode", required=True)
    server = subparsers.add_parser("serve")
    server.add_argument("--ready", type=Path, required=True)
    client = subparsers.add_parser("probe")
    client.add_argument("--host", required=True)
    client.add_argument("--port", required=True, type=int)
    client.add_argument("--expect", choices=("allow", "deny"), required=True)
    held = subparsers.add_parser("hold")
    held.add_argument("--host", required=True)
    held.add_argument("--port", required=True, type=int)
    held.add_argument("--ready", type=Path, required=True)
    held.add_argument("--proceed", type=Path, required=True)
    held.add_argument("--result", type=Path, required=True)
    arguments = parser.parse_args()
    if arguments.mode == "serve":
        serve(arguments.ready)
    elif arguments.mode == "probe":
        probe(arguments.host, arguments.port, arguments.expect)
    else:
        hold(
            arguments.host,
            arguments.port,
            arguments.ready,
            arguments.proceed,
            arguments.result,
        )


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("authority egress live probe failed\n")
        raise SystemExit(1)
