#!/usr/bin/env python3
"""Verify manager-driven closure in the disposable intake VM only."""
import subprocess
import time
from pathlib import Path


def run(*args, check=True):
    return subprocess.run(args, check=check, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, timeout=20).stdout.strip()


def prop(unit, name):
    return run("/usr/bin/systemctl", "show", "--value", "-p", name, unit)


coordinator, receiver, activation = "posta-coordinator.service", "posta-receiver.service", "posta-receiver.socket"
assert run("/usr/bin/id", "-u") == "0"
assert "/tests/helpers/intake-peer-service.mjs" in prop(coordinator, "ExecStart")
assert "NODE_ENV=test" in prop(coordinator, "Environment")
assert "/server/intake/receiver-service.mjs" in prop(receiver, "ExecStart")
assert "stop posta-receiver.socket posta-receiver.service" in prop(coordinator, "ExecStopPost")
assert prop(receiver, "Restart") == "no"
assert prop(coordinator, "Restart") == "no"
assert not prop(coordinator, "TriggeredBy"), "coordinator has an unreviewed activation path"
assert prop(receiver, "KillMode") == "control-group"
assert prop(receiver, "SendSIGKILL") == "yes"
assert prop(receiver, "TimeoutStopUSec") == "10s"
assert not prop(receiver, "BindsTo"), "receiver must not start coordinator through BindsTo"
try:
    run("/usr/bin/systemctl", "stop", activation, receiver, coordinator)
    run("/usr/bin/systemctl", "reset-failed", receiver, coordinator, check=False)
    run("/usr/bin/systemctl", "start", coordinator)
    run("/usr/bin/systemctl", "start", receiver)
    assert prop(receiver, "ActiveState") == "active"
    pid = prop(receiver, "MainPID")
    assert pid.isdigit() and int(pid) > 1
    assert Path(f"/proc/{pid}/comm").read_text().strip() == "node"
    # A stopped receiver cannot execute its JS peer-loss handler. The manager
    # must close it and its activation socket independently of that handler.
    run("/usr/bin/systemctl", "kill", "--signal=SIGSTOP", "--kill-who=all", receiver)
    assert "T" in Path(f"/proc/{pid}/status").read_text().split("State:", 1)[1].splitlines()[0]
    run("/usr/bin/systemctl", "kill", "--signal=SIGKILL", "--kill-who=main", coordinator)
    deadline = time.monotonic() + 15
    while prop(receiver, "ActiveState") not in ("inactive", "failed") or prop(activation, "ActiveState") != "inactive":
        assert time.monotonic() < deadline, "supervisor did not close suspended receiver and activation"
        time.sleep(0.05)
    assert prop(receiver, "MainPID") == "0"
    assert not Path(f"/proc/{pid}").exists(), "old receiver survived"
    assert not Path("/run/posta-public-intake/http.sock").exists(), "activation socket survived"
    assert prop(coordinator, "ActiveState") == "failed"
    print("supervisor closed suspended receiver and activation after coordinator failure")
finally:
    run("/usr/bin/systemctl", "stop", activation, receiver, coordinator, check=False)
