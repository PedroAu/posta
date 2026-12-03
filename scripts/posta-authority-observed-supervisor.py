#!/usr/bin/python3
"""Continuous four-role watchdog for AUTHORITY_OBSERVED_CLOSED_V1."""
import importlib.util
import grp
import json
import os
from pathlib import Path
import pwd
import re
import select
import stat
import sys
import time

ROOT = Path("/opt/posta/releases/authority-observed-closed-v1")
SOURCE = ROOT / "scripts/posta-operational-closed-supervisor.py"
STAGED_CREDENTIALS = Path(
    "/run/posta-authority-observer-credentials/authority-observed-closed-v1"
)
OBSERVER_CREDENTIAL_VIEW = Path(
    "/run/posta-authority-observer-credential-view"
)
CREDENTIAL_GROUP = "posta-observer-credentials"


def require(value):
    if not value:
        raise RuntimeError("authority observed supervisor unavailable")


EGRESS_FQDN = b"autoridade-posta.rhcursos.com.br"
RESOLVECTL_COMMANDS = {
    (
        b"/usr/bin/resolvectl",
        b"query",
        b"--legend=no",
        b"--type=A",
        EGRESS_FQDN,
    ),
    (
        b"/usr/bin/resolvectl",
        b"query",
        b"--legend=no",
        b"--type=AAAA",
        EGRESS_FQDN,
    ),
}
NFT_COMMANDS = {
    (b"/usr/sbin/nft", b"--check", b"--file", b"-"),
    (b"/usr/sbin/nft", b"--file", b"-"),
    (
        b"/usr/sbin/nft",
        b"--json",
        b"list",
        b"table",
        b"inet",
        b"posta_authority_egress",
    ),
    (b"/usr/sbin/nft", b"--json", b"list", b"tables"),
    (
        b"/usr/sbin/nft",
        b"delete",
        b"table",
        b"inet",
        b"posta_authority_egress",
    ),
}


def guard_child_command(executable, argv):
    command = tuple(argv)
    return (
        executable == Path("/usr/bin/resolvectl")
        and command in RESOLVECTL_COMMANDS
    ) or (
        executable == Path("/usr/sbin/nft")
        and command in NFT_COMMANDS
    )


def process_uid(path):
    status = {}
    for line in path.read_text(encoding="ascii").splitlines():
        if ":" in line:
            name, value = line.split(":", 1)
            status[name] = value.strip()
    values = [int(value) for value in status["Uid"].split()]
    require(len(values) == 4 and len(set(values)) == 1)
    return values[0]


def process_cgroup(path):
    entries = path.read_text(encoding="ascii").splitlines()
    unified = [line.split("::", 1)[1] for line in entries if line.startswith("0::")]
    require(len(unified) == 1)
    return os.path.normpath(unified[0])


def exact_uid_inventory(expected, proc=Path("/proc")):
    """Pin and account for every process using a protected service UID."""
    require(
        isinstance(expected, dict)
        and expected
        and all(
            isinstance(uid, int)
            and uid > 0
            and isinstance(value, tuple)
            and len(value) == 2
            and isinstance(value[0], int)
            and value[0] > 1
            and isinstance(value[1], str)
            and value[1].startswith("/")
            for uid, value in expected.items()
        )
    )
    observed = {uid: [] for uid in expected}
    entries = list(proc.iterdir())
    for entry in entries:
        if not entry.name.isascii() or not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid <= 1:
            continue
        descriptor = None
        try:
            descriptor = os.pidfd_open(pid)
            poller = select.poll()
            poller.register(descriptor, select.POLLIN)
            require(not poller.poll(0))
            uid_before = process_uid(entry / "status")
            if uid_before not in expected:
                continue
            cgroup = process_cgroup(entry / "cgroup")
            uid_after = process_uid(entry / "status")
            require(uid_after == uid_before and not poller.poll(0))
            observed[uid_before].append((pid, cgroup))
        except (FileNotFoundError, ProcessLookupError):
            continue
        finally:
            if descriptor is not None:
                os.close(descriptor)
    require(
        all(observed[uid] == [value] for uid, value in expected.items())
    )
    return True


def main():
    spec = importlib.util.spec_from_file_location("posta_closed_supervisor_primitive", SOURCE)
    require(spec is not None and spec.loader is not None)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    module.UNIT = "posta-authority-observed-supervisor.service"
    module.ROOT = ROOT
    module.MANIFEST = ROOT / "authority-observed-closed-integrity.json"
    module.ROLES = {
        "coordinator": ("posta-coordinator.service", "posta-coordinator"),
        "receiver": ("posta-receiver.service", "posta-receiver"),
        "worker": ("posta-worker.service", "posta-worker"),
        "observer": ("posta-authority-observer.service", "posta-authority-observer"),
    }
    module.UNIT_FILES = (
        "posta-authority-observed-closed.target", "system-posta.slice",
        "posta-authority-observed-closed.socket", "posta-receiver.socket",
        "posta-authority-observed-supervisor.service", "posta-coordinator.service",
        "posta-receiver.service", "posta-worker.service", "posta-authority-observer.service",
        "posta-authority-observer-credentials.service",
        "posta-authority-egress-guard.service", "posta-authority-egress.socket",
        "posta-authority-egress-dialer.service",
    )
    module.RUNTIME_FILES = (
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
    )
    original_fields = module.systemd_fields

    def checked_fields(unit):
        fields = original_fields(unit)
        if unit == module.UNIT:
            require(str(ROOT / "scripts/posta-authority-observed-supervisor.py") in fields["ExecStart"])
            fields["ExecStart"] = fields["ExecStart"].replace(
                "posta-authority-observed-supervisor.py", "posta-operational-closed-supervisor.py"
            )
        elif unit in {value[0] for value in module.ROLES.values()}:
            require(str(ROOT / "scripts/posta-authority-observed-peer.py") in fields["ExecStart"])
            fields["ExecStart"] = fields["ExecStart"].replace(
                "posta-authority-observed-peer.py", "posta-operational-closed-peer.py"
            )
            if unit == "posta-authority-observer.service":
                require(fields["PrivateNetwork"] == "yes")
                require(fields["RestrictAddressFamilies"] == "AF_UNIX")
        return fields

    module.systemd_fields = checked_fields
    role_entries = {
        role: ROOT / "scripts" / f"posta-{role}-authority-observed-closed.mjs"
        for role in module.ROLES
    }

    def executable_identity(pid, role):
        argv = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[:-1]
        require(argv == [os.fsencode(ROOT / "bin/node"), os.fsencode(role_entries[role])])

    module.executable_identity = executable_identity
    original_observe_roles = module.observe_roles
    credential_names = (
        "posta-authority-observer-config",
        "posta-authority-observer-certificate",
        "posta-authority-observer-private-key",
        "posta-authority-observer-server-ca",
    )
    credential_baseline = None
    egress_bound = None
    egress_config = Path("/etc/posta/authority-egress.json")
    egress_config_digest = module.digest(egress_config)
    observer_config = Path(
        "/etc/posta/credentials/posta-authority-observer-config.json"
    )
    observer_config_digest = module.digest(observer_config)
    credential_gid = grp.getgrnam(CREDENTIAL_GROUP).gr_gid
    require(credential_gid > 0 and grp.getgrnam(CREDENTIAL_GROUP).gr_mem == [])
    dialer_source = ROOT / "scripts/posta-authority-egress-dialer.py"
    dialer_spec = importlib.util.spec_from_file_location(
        "posta_authority_egress_dialer", dialer_source
    )
    require(dialer_spec is not None and dialer_spec.loader is not None)
    dialer_module = importlib.util.module_from_spec(dialer_spec)
    dialer_spec.loader.exec_module(dialer_module)

    def guard_cgroup(fields, main_pid):
        cgroup = Path("/sys/fs/cgroup" + fields["ControlGroup"] + "/cgroup.procs")
        last_error = None
        for _ in range(5):
            child_fds = []
            try:
                pids = [int(value) for value in cgroup.read_text(encoding="ascii").split()]
                require(main_pid in pids and 1 <= len(pids) <= 2)
                for pid in pids:
                    if pid == main_pid:
                        continue
                    pidfd = os.pidfd_open(pid)
                    child_fds.append(pidfd)
                    status = {}
                    for line in Path(f"/proc/{pid}/status").read_text(encoding="ascii").splitlines():
                        if ":" in line:
                            name, value = line.split(":", 1)
                            status[name] = value.strip()
                    require(
                        status["PPid"] == str(main_pid)
                        and status["State"].split()[0] not in {"T", "t", "X", "Z"}
                        and [int(value) for value in status["Uid"].split()] == [0] * 4
                        and [int(value) for value in status["Gid"].split()][:3] == [0] * 3
                    )
                    executable = Path(f"/proc/{pid}/exe").resolve()
                    argv = Path(f"/proc/{pid}/cmdline").read_bytes().split(b"\0")[:-1]
                    require(guard_child_command(executable, argv))
                    poller = select.poll()
                    poller.register(pidfd, select.POLLIN)
                    require(not poller.poll(0))
                return
            except (FileNotFoundError, ProcessLookupError, RuntimeError) as error:
                last_error = error
                time.sleep(0.01)
            finally:
                for descriptor in child_fds:
                    os.close(descriptor)
        raise RuntimeError("authority observed supervisor unavailable") from last_error

    def observe_egress(bound):
        roles = {
            "guard": ("posta-authority-egress-guard.service", "root", "root", "AF_UNIX AF_NETLINK"),
            "dialer": ("posta-authority-egress-dialer.service", "posta-authority-egress-dialer", "posta-channel", "AF_UNIX AF_INET AF_INET6"),
        }
        observed = {}
        for role, (unit, username, group, families) in roles.items():
            fields = module.systemd_fields(unit)
            require(fields["ActiveState"] == "active" and fields["Restart"] == "no")
            require(fields["ControlPID"] == "0")
            require(fields["TasksCurrent"].isdigit())
            require(fields["FragmentPath"] == str(module.SYSTEMD / unit))
            require(not fields["DropInPaths"])
            require(str(ROOT / "bin/python3") in fields["ExecStart"])
            require(str(ROOT / f"scripts/posta-authority-egress-{role}.py") in fields["ExecStart"])
            require(fields["User"] == username and fields["Group"] == group)
            require(fields["PrivateNetwork"] == "no")
            require(fields["RestrictAddressFamilies"] == families)
            require(fields["ProtectSystem"] == "strict")
            require(fields["MainPID"].isdigit() and int(fields["MainPID"]) > 1)
            pid = int(fields["MainPID"])
            identity = pwd.getpwnam(username)
            require(fields["ControlGroup"] == module.process_cgroup(pid))
            require(fields["ControlGroup"].endswith("/" + unit))
            cgroup = Path("/sys/fs/cgroup" + fields["ControlGroup"] + "/cgroup.procs")
            if role == "guard":
                require(1 <= int(fields["TasksCurrent"]) <= 2)
                guard_cgroup(fields, pid)
            else:
                require(fields["TasksCurrent"] == "1")
                require(cgroup.read_text(encoding="ascii").split() == [str(pid)])
            require(re.fullmatch(r"[a-f0-9]{32}", fields["InvocationID"]) is not None)
            module.process_status(pid, identity.pw_uid, identity.pw_gid)
            require(Path(f"/proc/{pid}/exe").resolve() == ROOT / "bin/python3")
            module.database_fds(pid, False)
            current = (pid, fields["InvocationID"], fields["ControlGroup"])
            if bound is not None:
                require(current == bound[role][:3])
                poller = select.poll()
                poller.register(bound[role][3], select.POLLIN)
                require(not poller.poll(0))
            observed[role] = current
        require(module.digest(egress_config) == egress_config_digest)
        require(module.digest(observer_config) == observer_config_digest)
        egress_value = json.loads(egress_config.read_bytes())
        observer_value = json.loads(observer_config.read_bytes())
        require(
            egress_value.get("fqdn") == "autoridade-posta.rhcursos.com.br"
            and egress_value.get("port") == 443
            and observer_value.get("origin")
            == "https://autoridade-posta.rhcursos.com.br"
        )
        state = dialer_module.load_state(
            expected_uid=pwd.getpwnam("posta-authority-egress-dialer").pw_uid
        )
        require(state["configDigest"] == egress_config_digest)
        if bound is not None:
            return bound
        pinned = {}
        try:
            for role, current in observed.items():
                pidfd = os.pidfd_open(current[0])
                poller = select.poll()
                poller.register(pidfd, select.POLLIN)
                require(not poller.poll(0))
                pinned[role] = (*current, pidfd)
            return pinned
        except BaseException:
            for item in pinned.values():
                os.close(item[3])
            raise

    def staging_unit():
        unit = "posta-authority-observer-credentials.service"
        fields = module.systemd_fields(unit)
        require(
            fields["ActiveState"] == "active"
            and fields["Restart"] == "no"
            and fields["MainPID"] == "0"
            and fields["ControlPID"] == "0"
            and fields["TasksCurrent"] in ("", "0")
            and fields["FragmentPath"] == str(module.SYSTEMD / unit)
            and not fields["DropInPaths"]
            and str(ROOT / "bin/python3") in fields["ExecStart"]
            and str(ROOT / "scripts/posta-authority-observer-credential-stage.py")
            in fields["ExecStart"]
            and fields["User"] in ("", "root")
            and fields["Group"] == CREDENTIAL_GROUP
            and fields["PrivateNetwork"] == "yes"
            and fields["RestrictAddressFamilies"] == "AF_UNIX"
            and fields["ProtectSystem"] == "strict"
        )

    def readonly_bind(pid):
        matches = []
        for line in Path(f"/proc/{pid}/mountinfo").read_text(encoding="ascii").splitlines():
            fields = line.split()
            if len(fields) >= 10 and fields[4] == str(OBSERVER_CREDENTIAL_VIEW):
                matches.append(fields)
        require(len(matches) == 1 and "ro" in matches[0][5].split(","))

    def secret_fds(pid):
        for entry in Path(f"/proc/{pid}/fd").iterdir():
            try:
                target = os.readlink(entry)
            except FileNotFoundError:
                continue
            require(not any(name in target for name in credential_names))

    def credential_files(pid):
        staging_unit()
        directory = Path(f"/proc/{pid}/root") / str(OBSERVER_CREDENTIAL_VIEW).lstrip("/")
        directory_info = directory.lstat()
        staged_info = STAGED_CREDENTIALS.lstat()
        require(
            stat.S_ISDIR(directory_info.st_mode)
            and directory_info.st_uid == 0
            and directory_info.st_gid == credential_gid
            and stat.S_IMODE(directory_info.st_mode) == 0o550
            and tuple(getattr(directory_info, field) for field in ("st_dev", "st_ino"))
            == tuple(getattr(staged_info, field) for field in ("st_dev", "st_ino"))
        )
        readonly_bind(pid)
        expected_names = set(credential_names) | {"manifest.json"}
        require({entry.name for entry in directory.iterdir()} == expected_names)
        values = []
        digests = {}
        for name in (*credential_names, "manifest.json"):
            path = directory / name
            require(not path.is_symlink())
            info = path.lstat()
            require(
                stat.S_ISREG(info.st_mode)
                and info.st_nlink == 1
                and info.st_uid == 0
                and info.st_gid == credential_gid
                and stat.S_IMODE(info.st_mode) == 0o440
                and info.st_size > 0
            )
            item_digest = module.digest(path, root_owned=False)
            digests[name] = item_digest
            values.append(tuple(
                getattr(info, field) for field in module.STABLE_FIELDS
            ) + (item_digest,))
        manifest = json.loads((directory / "manifest.json").read_bytes())
        require(
            set(manifest) == {
                "version", "generation", "certificateSha256", "publicKeySha256", "files"
            }
            and manifest["version"] == 1
            and manifest["generation"] == "authority-observed-closed-v1"
            and re.fullmatch(r"[a-f0-9]{64}", manifest["certificateSha256"])
            and re.fullmatch(r"[a-f0-9]{64}", manifest["publicKeySha256"])
            and manifest["files"] == {
                name: digests[name] for name in credential_names
            }
            and digests[credential_names[0]] == observer_config_digest
        )
        return (tuple(
            getattr(directory_info, field) for field in module.STABLE_FIELDS
        ), tuple(values))

    def observe_roles(bound):
        nonlocal credential_baseline, egress_bound
        observed = original_observe_roles(bound)
        observer_pid = observed["observer"][0]
        observer_status = {
            name: value.strip()
            for name, value in (
                line.split(":", 1)
                for line in Path(f"/proc/{observer_pid}/status")
                .read_text(encoding="ascii")
                .splitlines()
                if ":" in line
            )
        }
        require(
            credential_gid in [int(value) for value in observer_status["Groups"].split()]
            and observer_status.get("CapEff") == "0000000000000000"
        )
        for role, value in observed.items():
            secret_fds(value[0])
            if role != "observer":
                status = Path(f"/proc/{value[0]}/status").read_text(encoding="ascii")
                groups = next(line for line in status.splitlines() if line.startswith("Groups:"))
                require(credential_gid not in [int(item) for item in groups.split()[1:]])
        current = credential_files(observer_pid)
        if credential_baseline is None:
            credential_baseline = current
        require(current == credential_baseline)
        egress_bound = observe_egress(egress_bound)
        secret_fds(egress_bound["guard"][0])
        secret_fds(egress_bound["dialer"][0])
        protected = {
            pwd.getpwnam(username).pw_uid: (observed[role][0], observed[role][2])
            for role, (_, username) in module.ROLES.items()
        }
        dialer_uid = pwd.getpwnam("posta-authority-egress-dialer").pw_uid
        require(dialer_uid not in protected)
        protected[dialer_uid] = (
            egress_bound["dialer"][0],
            egress_bound["dialer"][2],
        )
        exact_uid_inventory(protected)
        return observed

    module.observe_roles = observe_roles
    module.main()


if __name__ == "__main__":
    try:
        main()
    except BaseException:
        sys.stderr.write("authority observed supervisor unavailable\n")
        raise SystemExit(1)
