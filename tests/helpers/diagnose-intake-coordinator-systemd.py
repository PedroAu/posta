#!/usr/bin/python3
"""Fixture-only coordinator traceback location probe without locals or secrets."""

import json
import os
import runpy
import sys
import traceback


SOURCE = "/opt/posta/libexec/posta-intake-coordinator-openat.py"


if os.geteuid() <= 1 or len(sys.argv) != 1:
    raise SystemExit(70)

namespace = runpy.run_path(SOURCE, run_name="posta_intake_coordinator_diagnostic")
try:
    namespace["main"]()
except BaseException as error:
    frames = [
        {
            "file": os.path.basename(frame.filename),
            "function": frame.name,
            "line": frame.lineno,
        }
        for frame in traceback.extract_tb(error.__traceback__)
        if frame.filename == SOURCE
    ]
    override_failures = []
    for path in namespace["UNIT_OVERRIDE_PATHS"]:
        try:
            namespace["_assert_absent_absolute"](path)
        except BaseException as probe_error:
            override_failures.append({"path": path, "errno": getattr(probe_error.__cause__, "errno", None)})
    print(json.dumps({"errorType": type(error).__name__, "frames": frames, "overrideFailures": override_failures}, sort_keys=True))
    raise SystemExit(71)
