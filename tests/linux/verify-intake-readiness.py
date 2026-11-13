#!/usr/bin/env python3
"""Exercise delayed startup and coordinator loss in the disposable VM."""
import subprocess
import time
from pathlib import Path


def run(*args, check=True):
    return subprocess.run(args, check=check, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, timeout=15).stdout.strip()


def prop(unit, name):
    return run("/usr/bin/systemctl", "show", "--value", "-p", name, unit)


coordinator, receiver, socket_unit = "posta-coordinator.service", "posta-receiver.service", "posta-receiver.socket"
hold = Path("/var/lib/posta-coordinator/hold-ready")
assert run("/usr/bin/id", "-u") == "0"
assert "/tests/helpers/intake-peer-service.mjs" in prop(coordinator, "ExecStart")
assert "NODE_ENV=test" in prop(coordinator, "Environment")
assert "/server/intake/receiver-service.mjs" in prop(receiver, "ExecStart")
assert prop(receiver, "Type") == "notify" and prop(receiver, "NotifyAccess") == "main"
assert not hold.exists()
try:
    run("/usr/bin/systemctl", "stop", receiver, socket_unit, coordinator)
    run("/usr/bin/systemctl", "reset-failed", receiver, coordinator, check=False)
    hold.touch(mode=0o600, exist_ok=False)
    run("/usr/bin/systemctl", "start", coordinator)
    run("/usr/bin/systemctl", "start", "--no-block", receiver)
    deadline = time.monotonic() + 15
    while True:
        state, pid = prop(receiver, "ActiveState"), prop(receiver, "MainPID")
        assert state != "active", "receiver marked ready before coordinator"
        if state == "activating" and pid.isdigit() and int(pid) > 1 and Path(f"/proc/{pid}/comm").read_text().strip() == "node":
            break
        assert time.monotonic() < deadline, "fixture did not reach readiness wait"
        time.sleep(0.05)
    run("/usr/bin/systemctl", "kill", "--signal=SIGKILL", "--kill-who=main", coordinator)
    deadline = time.monotonic() + 8
    while prop(receiver, "ActiveState") == "activating":
        assert time.monotonic() < deadline, "receiver did not fail after loss"
        time.sleep(0.05)
    assert prop(receiver, "ActiveState") in ("failed", "inactive")
    assert prop(receiver, "MainPID") == "0"
    print("receiver stayed activating until authenticated coordinator; peer loss failed startup")
finally:
    hold.unlink(missing_ok=True)
    run("/usr/bin/systemctl", "stop", receiver, socket_unit, coordinator, check=False)
