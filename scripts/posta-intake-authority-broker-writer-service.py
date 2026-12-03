#!/usr/bin/python3
"""Start only the broker writer generation with its own systemd credentials."""

import importlib.util


SOURCE = "/opt/posta/libexec/posta_intake_authority_unix.py"


def main():
    spec = importlib.util.spec_from_file_location("posta_intake_authority_unix", SOURCE)
    if spec is None or spec.loader is None:
        raise RuntimeError("intake authority broker writer unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.run_broker_writer_service()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
