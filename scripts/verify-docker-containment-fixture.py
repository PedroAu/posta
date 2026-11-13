#!/usr/bin/env python3
"""Synthetic Docker descriptor/restart experiment; never targets Posta.

Creates and removes one network-isolated disposable container and temp file.
It does not prove fencing of the operational host or external credentials.
"""
import json
import os
import secrets
import subprocess
import tempfile
import time
from pathlib import Path

IMAGE = "sha256:14078204b6bb268c107ceff6d3c43f45a888105e5c2b18b14c32b3409d93a1b0"
CHILD = """import os,time
fd=os.open('/lab/marker',os.O_WRONLY|os.O_CREAT|os.O_APPEND,0o600)
os.fchmod(fd,0)
while True:
    os.write(fd,b'x')
    os.fsync(fd)
    time.sleep(0.15)
"""


def docker(*args):
    return subprocess.run(["docker", *args], check=True, capture_output=True, text=True, timeout=20).stdout.strip()


def wait_for(predicate):
    end = time.monotonic() + 12
    while time.monotonic() < end:
        if predicate():
            return
        time.sleep(0.1)
    raise RuntimeError("fixture did not reach expected state")


def main():
    name = "posta-containment-fixture-" + secrets.token_hex(8)
    created = False
    with tempfile.TemporaryDirectory(prefix="posta-container-fixture-") as directory:
        marker = Path(directory) / "marker"
        try:
            docker("image", "inspect", IMAGE)
            docker("run", "--detach", "--pull", "never", "--name", name,
                   "--network", "none", "--read-only", "--restart", "unless-stopped",
                   "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                   "--tmpfs", "/tmp:rw,nosuid,nodev,size=16m", "--mount",
                   f"type=bind,source={directory},target=/lab", IMAGE, "python3", "-c", CHILD)
            created = True
            wait_for(lambda: marker.exists() and marker.stat().st_size >= 2)
            initial = marker.stat().st_size
            wait_for(lambda: marker.stat().st_size > initial)
            if marker.stat().st_mode & 0o777:
                raise RuntimeError("fixture mode was not removed")
            docker("update", "--restart=no", name)
            docker("kill", "--signal", "KILL", name)
            wait_for(lambda: docker("inspect", "--format", "{{.State.Running}}", name) == "false")
            stopped_size = marker.stat().st_size
            time.sleep(1)
            if marker.stat().st_size != stopped_size or docker("inspect", "--format", "{{.State.Running}}", name) != "false":
                raise RuntimeError("fixture process continued after termination")
            docker("start", name)
            time.sleep(1)
            blocked_on_restart = marker.stat().st_size == stopped_size
            if blocked_on_restart:
                if docker("inspect", "--format", "{{.State.Running}}", name) != "false":
                    raise RuntimeError("fixture restart outcome unclear")
                os.chmod(marker, 0o600)
                docker("start", name)
            wait_for(lambda: marker.stat().st_size > stopped_size)
            print(json.dumps({"already_open_fd_survived_mode_removal": True,
                              "stopped_process_writes_stopped": True,
                              "restart_without_permissions_blocked": blocked_on_restart,
                              "explicit_restart_with_access_resumed_writes": True,
                              "operational_host_tested": False}))
        finally:
            if created:
                docker("rm", "--force", name)
            if marker.exists():
                os.chmod(marker, 0o600)


if __name__ == "__main__":
    main()
