#!/usr/bin/python3
"""Sample live nft set membership during one DNS rotation."""

import argparse
import json
from pathlib import Path
import subprocess
import time


def addresses(document):
    result = []
    for wrapper in document.get("nftables", []):
        value = wrapper.get("set") if isinstance(wrapper, dict) else None
        if not isinstance(value, dict) or value.get("name") not in {
            "allowed_v4",
            "allowed_v6",
        }:
            continue
        for element in value.get("elem", []):
            if isinstance(element, dict) and isinstance(element.get("elem"), dict):
                result.append(element["elem"].get("val"))
    return sorted(item for item in result if isinstance(item, str))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--ready", type=Path, required=True)
    parser.add_argument("--seconds", type=float, default=8.0)
    arguments = parser.parse_args()
    deadline = time.monotonic() + arguments.seconds
    snapshots = []
    arguments.ready.write_text("ready\n", encoding="ascii")
    while time.monotonic() < deadline:
        result = subprocess.run(
            [
                "/usr/sbin/nft",
                "--json",
                "list",
                "table",
                "inet",
                "posta_authority_egress",
            ],
            check=False,
            capture_output=True,
            timeout=1,
        )
        if result.returncode == 0:
            current = addresses(json.loads(result.stdout))
            if not snapshots or current != snapshots[-1]:
                snapshots.append(current)
        time.sleep(0.02)
    arguments.output.write_text(
        json.dumps(snapshots, separators=(",", ":")) + "\n",
        encoding="ascii",
    )


if __name__ == "__main__":
    main()
