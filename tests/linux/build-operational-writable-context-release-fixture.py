#!/usr/bin/python3
"""Build the real context bundle plus the packager's loader/bootstrap bytes."""

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import stat
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
PACKAGER_PATH = ROOT / "scripts/package-intake-coordinator-release.py"
ENTRY = ROOT / "scripts/posta-intake-coordinator-context.mjs"
SPEC = importlib.util.spec_from_file_location("posta_intake_packager_fixture", PACKAGER_PATH)
PACKAGER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PACKAGER)


def write_exclusive(path, value):
    descriptor = os.open(
        path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o444
    )
    try:
        offset = 0
        while offset < len(value):
            count = os.write(descriptor, value[offset:])
            if count <= 0:
                raise RuntimeError("release fixture unavailable")
            offset += count
        os.fchmod(descriptor, 0o444)
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def main():
    if len(sys.argv) != 2:
        raise RuntimeError("release fixture unavailable")
    output = Path(sys.argv[1]).resolve()
    info = output.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.geteuid()
        or stat.S_IMODE(info.st_mode) != 0o700
        or any(output.iterdir())
    ):
        raise RuntimeError("release fixture unavailable")
    bundle = output / "context.mjs"
    metafile = output / "metafile.json"
    result = subprocess.run(
        [
            str(PACKAGER.ESBUILD),
            str(ENTRY),
            "--bundle",
            "--platform=node",
            "--target=node22",
            "--format=esm",
            "--packages=bundle",
            "--legal-comments=none",
            "--minify-syntax",
            "--log-level=error",
            f"--metafile={metafile}",
            f"--outfile={bundle}",
        ],
        cwd=ROOT,
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=60,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C", "TZ": "UTC"},
    )
    if result.returncode != 0 or result.stdout or result.stderr:
        raise RuntimeError("release fixture unavailable")
    bundle_bytes = bundle.read_bytes()
    builtins = PACKAGER._assert_self_contained_bundle(bundle_bytes, metafile.read_bytes())
    loader_bytes = PACKAGER._loader_source(builtins)
    bootstrap_bytes = PACKAGER._bootstrap_source()
    metafile.unlink()
    os.chmod(bundle, 0o444)
    write_exclusive(output / "loader.mjs", loader_bytes)
    write_exclusive(output / "bootstrap.mjs", bootstrap_bytes)
    print(
        json.dumps(
            {
                "bootstrapSha256": hashlib.sha256(bootstrap_bytes).hexdigest(),
                "bundleSha256": hashlib.sha256(bundle_bytes).hexdigest(),
                "builtins": list(builtins),
                "loaderSha256": hashlib.sha256(loader_bytes).hexdigest(),
            },
            sort_keys=True,
            separators=(",", ":"),
        )
    )


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        raise SystemExit(1)
