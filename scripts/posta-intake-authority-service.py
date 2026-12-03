#!/usr/bin/python3
import importlib.util


SOURCE = "/opt/posta/libexec/posta_intake_authority_unix.py"
SPEC = importlib.util.spec_from_file_location("posta_intake_authority_unix", SOURCE)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


if __name__ == "__main__":
    try:
        MODULE.run_service()
    except BaseException:
        raise SystemExit(1)
