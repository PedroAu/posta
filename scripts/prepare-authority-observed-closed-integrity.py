#!/usr/bin/python3
"""Install-time manifest builder for AUTHORITY_OBSERVED_CLOSED_V1."""
import importlib.util
from pathlib import Path
import sys

ROOT = Path("/opt/posta/releases/authority-observed-closed-v1")


def main():
    source = ROOT / "scripts/prepare-operational-closed-integrity.py"
    spec = importlib.util.spec_from_file_location("posta_closed_integrity_primitive", source)
    if spec is None or spec.loader is None:
        raise RuntimeError("authority observed integrity unavailable")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.ROOT = ROOT
    module.MANIFEST = ROOT / "authority-observed-closed-integrity.json"
    module.FIXED = (
        "bin/node", "bin/python3", "scripts/posta-operational-closed-peer.py",
        "scripts/posta-operational-closed-supervisor.py",
        "scripts/posta-authority-observed-peer.py",
        "scripts/posta-authority-observed-supervisor.py",
        "scripts/posta-authority-observer-credential-stage.py",
        "scripts/posta-authority-egress-guard.py",
        "scripts/posta-authority-egress-dialer.py",
        "scripts/prepare-authority-observed-closed-integrity.py",
        "scripts/posta-coordinator-authority-observed-closed.mjs",
        "scripts/posta-receiver-authority-observed-closed.mjs",
        "scripts/posta-worker-authority-observed-closed.mjs",
        "scripts/posta-observer-authority-observed-closed.mjs",
        "units/posta-authority-observed-closed.target", "units/system-posta.slice",
        "units/posta-authority-observed-closed.socket", "units/posta-receiver.socket",
        "units/posta-authority-observed-supervisor.service", "units/posta-coordinator.service",
        "units/posta-receiver.service", "units/posta-worker.service",
        "units/posta-authority-observer-credentials.service",
        "units/posta-authority-observer.service",
        "units/posta-authority-egress-guard.service",
        "units/posta-authority-egress.socket",
        "units/posta-authority-egress-dialer.service",
    )
    module.main()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("authority observed integrity unavailable\n")
        raise SystemExit(1)
