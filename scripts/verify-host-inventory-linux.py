#!/usr/bin/env python3
"""Exercise process inventory on synthetic files and a real Linux /proc.

This observation is not host fencing and must not be used as a readiness gate.
Run only in a disposable isolated container, never against operational data.
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

from posta_host_inventory import _target_identities, boot_identity, process_inventory


def main():
    if sys.platform != "linux" or os.environ.get("POSTA_INVENTORY_LAB") != "1":
        raise RuntimeError("isolated Linux fixture required")
    with tempfile.TemporaryDirectory(prefix="posta-proc-fixture-") as directory:
        database = Path(directory) / "synthetic.sqlite"
        database.write_bytes(b"synthetic fixture only")
        child = subprocess.Popen(
            [sys.executable, "-c", "import os,sys; f=open(sys.argv[1],'rb'); print('ready',flush=True); sys.stdin.read()", str(database)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True,
        )
        try:
            if child.stdout.readline().strip() != "ready":
                raise RuntimeError("fixture child unavailable")
            before = boot_identity("/proc")
            identities, _ = _target_identities(database)
            result = process_inventory("/proc", identities)
            after = boot_identity("/proc")
            if not before["value"] or before != after or result["reason"] not in (None, "partial_proc_visibility"):
                raise RuntimeError(f"fixture process visibility incomplete: {result['reason']} ({result.get('unavailable_observations', 0)})")
            if os.environ.get("POSTA_EXPECT_FULL_PROC") == "1" and result["reason"] is not None:
                raise RuntimeError("fixture unexpectedly reported partial process visibility")
            first_reason = result["reason"]
            matches = [entry for entry in result["value"] if entry["pid"] == child.pid]
            if len(matches) != 1 or not matches[0]["start_tick"].isdigit() or not any(
                fd["resource"] == "database" for fd in matches[0]["matching_fds"]
            ):
                raise RuntimeError("open fixture descriptor was not observed")
            child.stdin.close()
            if child.wait(timeout=5) != 0:
                raise RuntimeError("fixture child did not exit cleanly")
            result = process_inventory("/proc", identities)
            if result["reason"] not in (None, "partial_proc_visibility") or any(entry["pid"] == child.pid for entry in result["value"]):
                raise RuntimeError("fixture process disappearance not observed")
            if os.environ.get("POSTA_EXPECT_FULL_PROC") == "1" and result["reason"] is not None:
                raise RuntimeError("fixture unexpectedly reported partial process visibility after exit")
            print(json.dumps({"linux_proc_fixture": "passed", "open_database_observed": True, "exit_observed": True,
                              "first_scan_reason": first_reason, "second_scan_reason": result["reason"]}))
        finally:
            if child.poll() is None:
                child.kill()
                child.wait(timeout=5)
            child.stdout.close()


if __name__ == "__main__":
    main()
