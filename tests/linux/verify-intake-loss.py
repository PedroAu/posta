#!/usr/bin/env python3
"""Test coordinator loss only in the explicitly identified disposable VM."""
import socket
import subprocess
import time
from pathlib import Path


def run(*args, check=True):
    return subprocess.run(args, check=check, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, timeout=15).stdout.strip()


def prop(unit, name):
    return run("/usr/bin/systemctl", "show", "--value", "-p", name, unit)


coordinator = "posta-coordinator.service"
receiver = "posta-receiver.service"
socket_unit = "posta-receiver.socket"
assert run("/usr/bin/id", "-u") == "0"
assert "/tests/helpers/intake-peer-service.mjs" in prop(coordinator, "ExecStart")
assert "NODE_ENV=test" in prop(coordinator, "Environment")
assert "/server/intake/receiver-service.mjs" in prop(receiver, "ExecStart")
assert prop(receiver, "Restart") == "no"
assert prop(socket_unit, "Listen") == "/run/posta-public-intake/http.sock (Stream)"
try:
    run("/usr/bin/systemctl", "stop", receiver, socket_unit, coordinator)
    # systemd may unload a stopped, non-failed unit; starting reloads it.
    run("/usr/bin/systemctl", "reset-failed", receiver, coordinator, check=False)
    run("/usr/bin/systemctl", "start", coordinator)
    run("/usr/bin/systemctl", "start", receiver)
    assert prop(coordinator, "ActiveState") == prop(receiver, "ActiveState") == "active"
    # Type=exec marks the Python launcher active before peer authentication.
    # Wait for both launchers to exec Node and prove HTTP is being served.
    deadline = time.monotonic() + 20
    while True:
        pids = [prop(unit, "MainPID") for unit in (coordinator, receiver)]
        if all(pid.isdigit() and int(pid) > 1 and Path(f"/proc/{pid}/comm").read_text().strip() == "node" for pid in pids):
            break
        assert time.monotonic() < deadline, "authenticated fixture not ready"
        time.sleep(0.05)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as check:
        check.settimeout(5)
        check.connect("/run/posta-public-intake/http.sock")
        check.sendall(b"GET /u/fixture HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
        assert b" 503 " in check.recv(1024).split(b"\r\n", 1)[0]
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as request:
        request.settimeout(5)
        request.connect("/run/posta-public-intake/http.sock")
        # Keep a request body incomplete while the coordinator dies.
        request.sendall(b"POST /u/fixture/one-click HTTP/1.1\r\nHost: localhost\r\n"
                        b"Content-Type: application/x-www-form-urlencoded\r\nContent-Length: 40\r\n\r\nList-")
        run("/usr/bin/systemctl", "kill", "--signal=SIGKILL", "--kill-who=main", coordinator)
        assert request.recv(4096) == b"", "in-flight HTTP socket remained open or got a response"
    deadline = time.monotonic() + 5
    while prop(receiver, "ActiveState") not in ("failed", "inactive"):
        assert time.monotonic() < deadline, "receiver did not stop"
        time.sleep(0.05)
    # Either the receiver observes peer loss first (exit 1), or the fixed
    # coordinator stop hook closes it through the service manager.
    assert prop(receiver, "ActiveState") in ("failed", "inactive")
    assert prop(receiver, "MainPID") == "0"
    assert prop(coordinator, "ActiveState") == "failed"
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as request:
        request.settimeout(5)
        try:
            request.connect("/run/posta-public-intake/http.sock")
            request.sendall(b"GET /u/fixture HTTP/1.1\r\nHost: localhost\r\n\r\n")
            reply = request.recv(4096)
        except (ConnectionResetError, ConnectionRefusedError, FileNotFoundError):
            reply = b""
        assert not reply.startswith(b"HTTP/1.1 2"), "unexpected success after coordinator loss"
    assert prop(receiver, "ActiveState") != "active"
    print("coordinator loss closed in-flight HTTP; receiver stopped; no receiver reactivation")
finally:
    run("/usr/bin/systemctl", "stop", receiver, socket_unit, coordinator, check=False)
