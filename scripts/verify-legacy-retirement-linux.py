#!/usr/bin/env python3
"""Run the retirement procedure on two disposable containers and a transiently installed fixture unit."""
import argparse
from contextlib import ExitStack
import importlib.util
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import tempfile
import sys

ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("legacy", ROOT / "scripts/retire-legacy-app.py")
legacy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(legacy)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image-id", required=True, help="Local Linux image with /bin/sleep")
    image = parser.parse_args().image_id
    if os.getuid() or not re.fullmatch(r"sha256:[0-9a-f]{64}", image):
        parser.error("requires Linux root and an existing immutable local image ID")
    run = legacy.run
    docker = legacy.DOCKER
    ctl = legacy.SYSTEMCTL
    run(*docker, "image", "inspect", "--format", "{{.Id}}", image)
    project = "posta-retire-test-" + secrets.token_hex(12)
    print("fixture=" + project, file=sys.stderr, flush=True)
    legacy.PROJECT = project
    legacy.UNIT = project + ".service"
    legacy.UNIT_DIR = "/run/systemd/system"
    fragment = Path(legacy.UNIT_DIR) / legacy.UNIT
    dropin = Path(legacy.dropin_path())
    with tempfile.TemporaryDirectory(prefix=project + "-", dir="/run") as tmp, ExitStack() as cleanup:
        legacy.WORKDIR = tmp
        launch = Path(tmp) / "launched"
        stop = Path(tmp) / "whole-stack-stop"
        with fragment.open("x") as f:
            f.write(f"[Service]\nType=oneshot\nRemainAfterExit=yes\nExecStart=/usr/bin/touch {launch}\n"
                    f"ExecStop=/usr/bin/touch {stop}\n")
        cleanup.callback(run, *ctl, "daemon-reload")
        cleanup.callback(fragment.unlink)
        dropin.parent.mkdir()
        cleanup.callback(dropin.parent.rmdir)
        run(*ctl, "daemon-reload")
        cleanup.callback(run, *ctl, "stop", legacy.UNIT)
        run(*ctl, "start", legacy.UNIT)
        if not launch.is_file() or legacy.unit_retired():
            raise RuntimeError("unexpected initial systemd state")
        launch.unlink()
        for service in ("app", "caddy"):
            name = project + "-" + service
            # Register cleanup after create and before starting any process.
            container_id = run(*docker, "create", "--pull=never", "--name", name, "--network=none",
                               "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
                               "--pids-limit=12", "--memory=32m", "--log-driver=none", "--restart=unless-stopped",
                               "--label", "com.docker.compose.project=" + project,
                               "--label", "com.docker.compose.service=" + service,
                               "--label", "com.docker.compose.project.working_dir=" + tmp,
                               "--entrypoint=/bin/sleep", image, "600")
            cleanup.callback(run, *docker, "rm", "-fv", container_id)
            run(*docker, "start", container_id)
        app, proxy = legacy.container("app"), legacy.container("caddy")
        shutil.copyfile(ROOT / "infra/aws/cutover/posta.service.d" / dropin.name, dropin)
        cleanup.callback(dropin.unlink)
        run(*ctl, "daemon-reload")
        result = legacy.retire(app["id"], proxy["id"])
        run(*ctl, "stop", legacy.UNIT)
        run(*ctl, "start", legacy.UNIT)
        if (launch.exists() or stop.exists() or legacy.container("caddy") != proxy
                or legacy.retire(app["id"], proxy["id"]) != result):
            raise RuntimeError("fixture startup, shutdown or proxy changed unexpectedly")
    print(json.dumps({"retired": True, "proxy_process_preserved": True,
                      "legacy_unit_launch_and_whole_stack_stop_suppressed": True, "cleanup": "completed"}))


if __name__ == "__main__":
    main()
