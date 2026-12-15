#!/usr/bin/env python3
"""Identify, then retire only the pinned Posta Compose app during cutover."""
import argparse
import json
import re
import subprocess
import sys

WORKDIR = "/opt/posta/app/infra/aws"
PROJECT = "aws"
UNIT = "posta.service"
UNIT_DIR = "/etc/systemd/system"


DOCKER = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
SYSTEMCTL = ["/usr/bin/systemctl", "--system", "--no-pager"]
FIELDS = ('{{.Id}} {{.State.Status}} {{.HostConfig.RestartPolicy.Name}} {{.State.StartedAt}} {{.State.Pid}} '
          '{{index .Config.Labels "com.docker.compose.project"}} '
          '{{index .Config.Labels "com.docker.compose.service"}} '
          '{{index .Config.Labels "com.docker.compose.project.working_dir"}}')


def dropin_path():
    return f"{UNIT_DIR}/{UNIT}.d/90-retire-compose.conf"


class Refused(Exception):
    pass


def run(*args):
    return subprocess.run(args, capture_output=True, text=True, check=True, timeout=55,
                          env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"}).stdout.strip()


def container(service):
    ids = run(*DOCKER, "ps", "-aq", "--no-trunc", "--filter",
              f"label=com.docker.compose.project.working_dir={WORKDIR}",
              "--filter", f"label=com.docker.compose.service={service}",
              "--filter", f"label=com.docker.compose.project={PROJECT}")
    if not re.fullmatch("[a-f0-9]{64}", ids):
        raise Refused(f"{service}: expected exactly one full container ID")
    fields = run(*DOCKER, "inspect", "--type", "container", "--format", FIELDS, ids).split()
    if fields[5:] != [PROJECT, service, WORKDIR] or fields[0] != ids or not fields[4].isdigit():
        raise Refused(f"{service}: incomplete inspection")
    return dict(zip(("id", "status", "restart", "started", "pid"), fields[:5]))


def unit_retired():
    props = ("NeedDaemonReload", "LoadState", "FragmentPath", "DropInPaths", "Job",
             "OnFailure", "OnSuccess", "FailureAction", "SuccessAction", "Restart",
             "Requires", "Wants", "Requisite", "BindsTo", "Upholds", "TriggeredBy")
    result = run(*SYSTEMCTL, "show", "--all", "--property=" + ",".join(props), UNIT)
    observed = dict(line.split("=", 1) for line in result.splitlines() if "=" in line)
    dependencies = {name: observed.pop(name, None) for name in ("Requires", "Wants", "Requisite", "BindsTo", "Upholds", "TriggeredBy")}
    # The historical unit explicitly requires docker.service; the others are
    # default systemd dependencies. Any additional activation or trigger is
    # unreviewed and blocks this particular retirement procedure.
    allowed_requires = {"docker.service", "-.mount", "system.slice", "sysinit.target"}
    if (dependencies["Requires"] is None or not set(dependencies["Requires"].split()).issubset(allowed_requires)
            or any(dependencies[name] != "" for name in ("Wants", "Requisite", "BindsTo", "Upholds", "TriggeredBy"))):
        return False
    if observed.get("Job") == "0":
        observed["Job"] = ""
    if observed != dict(NeedDaemonReload="no", LoadState="loaded", Job="",
                        FragmentPath=f"{UNIT_DIR}/{UNIT}", DropInPaths=dropin_path(),
                        OnFailure="", OnSuccess="", FailureAction="none", SuccessAction="none", Restart="no"):
        return False
    # systemctl show omits empty command arrays even with --all on AL2023.
    # The D-Bus property call returns one typed JSON record per requested hook.
    suffix = "".join(ch if ch.isascii() and ch.isalnum() else f"_{ord(ch):02x}" for ch in UNIT)
    hooks = ("ExecStart", "ExecCondition", "ExecStartPre", "ExecStartPost", "ExecReload", "ExecStop", "ExecStopPost")
    lines = run("/usr/bin/busctl", "--system", "--json=short", "get-property", "org.freedesktop.systemd1",
                "/org/freedesktop/systemd1/unit/" + suffix, "org.freedesktop.systemd1.Service", *hooks).splitlines()
    if len(lines) != len(hooks):
        return False
    for hook, line in zip(hooks, lines):
        value = json.loads(line)
        if not isinstance(value, dict) or value.get("type") != "a(sasbttttuii)":
            return False
        entries = value.get("data")
        if hook in ("ExecStart", "ExecCondition"):
            if (not isinstance(entries, list) or len(entries) != 1 or not isinstance(entries[0], list)
                    or len(entries[0]) != 10 or entries[0][:2] != ["/usr/bin/false", ["/usr/bin/false"]]
                    or entries[0][2] is not False):
                return False
        elif entries != []:
            return False
    return True


def retire(app_id, proxy_id):
    def inspect_target():
        app, proxy = container("app"), container("caddy")
        if app["id"] != app_id or proxy["id"] != proxy_id or app_id == proxy_id:
            raise Refused("cutover target changed")
        if proxy["status"] != "running" or int(proxy["pid"]) == 0:
            raise Refused("HTTPS proxy unavailable")
        if not unit_retired():
            raise Refused("legacy unit still active as a launcher, pending a job or unverifiable")
        return app, proxy

    app, proxy = inspect_target()
    # Docker can restart the process without changing the container ID.
    # Never transfer a retirement decision to a different observed start.
    initial = app
    if not ((app["status"] == "running" and int(app["pid"]) > 0)
            or (app["status"] == "exited" and app["pid"] == "0")):
        raise Refused("app state requires reconciliation")
    if app["restart"] != "no":
        run(*DOCKER, "update", "--restart=no", app_id)
    app, current_proxy = inspect_target()
    if any(app[key] != initial[key] for key in ("started", "pid", "status")):
        raise Refused("app process changed during retirement, reconcile before continuing")
    if app["restart"] != "no" or current_proxy != proxy:
        raise Refused("restart policy or proxy continuity unverifiable")
    if app["status"] == "running":
        run(*DOCKER, "stop", "-t", "30", app_id)
    app, current_proxy = inspect_target()
    if (app["started"] != initial["started"] or current_proxy != proxy
            or (app["status"], app["restart"], app["pid"]) != ("exited", "no", "0")):
        raise Refused("app exit or proxy continuity unverifiable")
    return {"app": app, "proxy": proxy, "result": "pinned_app_exited"}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("inspect")
    cutover = sub.add_parser("retire")
    cutover.add_argument("--app-id", required=True)
    cutover.add_argument("--proxy-id", required=True)
    args = parser.parse_args()
    try:
        if args.action == "inspect":
            result = {"app": container("app"), "proxy": container("caddy"), "unit_retired": unit_retired()}
        else:
            result = retire(args.app_id, args.proxy_id)
        print(json.dumps(result))
    except (Refused, OSError, subprocess.SubprocessError, ValueError) as exc:
        print(json.dumps({"result": "incomplete", "reason": str(exc) if isinstance(exc, Refused)
                          else type(exc).__name__}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
