#!/usr/bin/python3
"""Fixture-only traceback location probe; never prints locals or credentials."""

import json
import os
import runpy
import stat
import traceback


SOURCE = "/opt/posta/libexec/posta-witness-observe-service.py"


if os.geteuid() <= 1 or len(__import__("sys").argv) != 1:
    raise SystemExit(70)

namespace = runpy.run_path(SOURCE, run_name="posta_witness_observe_diagnostic")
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
        if frame.filename in (SOURCE, "/opt/posta/libexec/posta-witness-observe-unix.py")
    ]
    metadata = []
    for path in ("/run/credentials", namespace["DIRECTORY"], namespace["DIRECTORY"] + "/posta-witness-observe-unix-sha256"):
        try:
            info = os.stat(path)
            metadata.append({"path": path, "uid": info.st_uid, "gid": info.st_gid, "mode": oct(stat.S_IMODE(info.st_mode))})
        except OSError as stat_error:
            metadata.append({"path": path, "errno": stat_error.errno})
    print(json.dumps({"errorType": type(error).__name__, "frames": frames, "credentialMetadata": metadata, "uid": os.geteuid(), "gid": os.getegid()}, sort_keys=True))
    raise SystemExit(71)
