#!/usr/bin/python3
"""Linux proof of the observer backend's Unix greeting, TLS/SNI and HTTP path.

The witness envelope and plans are synthetic and keep every gate false.  This
fixture proves transport binding only; it does not prove witness authority.
"""

import base64
import importlib.util
import json
import os
from pathlib import Path
import selectors
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import time


OBSERVER_UID = 21002
OBSERVER_GID = 22002
DIALER = {"main": (21003, 22003), "dlq": (21004, 22004)}
SOCKET_ROOT = Path("/run/posta-authority-egress-v2")
MAX_OUTPUT = 65_536


def unavailable():
    return RuntimeError("witness observer TLS fixture unavailable")


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run(command, cwd=None):
    result = subprocess.run(
        command,
        cwd=cwd,
        check=False,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        timeout=15,
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
    )
    if result.returncode:
        raise unavailable()


def make_pki(root, kind):
    directory = root / kind
    directory.mkdir(mode=0o755)
    hostname = f"{kind}-witness.test"
    run([
        "/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
        "-days", "1", "-subj", f"/CN={kind}-fixture-ca",
        "-keyout", "ca.key", "-out", "ca.pem",
    ], directory)
    run([
        "/usr/bin/openssl", "req", "-newkey", "rsa:2048", "-nodes",
        "-subj", f"/CN={hostname}", "-keyout", "server.key",
        "-out", "server.csr",
    ], directory)
    (directory / "ext.cnf").write_text(
        f"subjectAltName=DNS:{hostname}\nextendedKeyUsage=serverAuth\n",
        encoding="ascii",
    )
    run([
        "/usr/bin/openssl", "x509", "-req", "-days", "1",
        "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key",
        "-CAcreateserial", "-extfile", "ext.cnf", "-out", "server.pem",
    ], directory)
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.minimum_version = ssl.TLSVersion.TLSv1_2
    server.load_cert_chain(directory / "server.pem", directory / "server.key")
    server.set_alpn_protocols(["http/1.1"])
    client = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    client.minimum_version = ssl.TLSVersion.TLSv1_2
    client.load_verify_locations(cafile=directory / "ca.pem")
    client.set_alpn_protocols(["http/1.1"])
    return {
        "hostname": hostname,
        "server": server,
        "client": client,
        "ca": directory / "ca.pem",
    }


def drop(uid, gid):
    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)


def wait(pid, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            return status
        time.sleep(0.01)
    os.kill(pid, signal.SIGKILL)
    os.waitpid(pid, 0)
    raise unavailable()


def terminate(pid):
    try:
        child, status = os.waitpid(pid, os.WNOHANG)
        if child:
            return status
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        return os.waitpid(pid, 0)[1]
    except ChildProcessError:
        return 0


def read_pipe(descriptor):
    chunks = bytearray()
    while len(chunks) <= MAX_OUTPUT:
        value = os.read(descriptor, MAX_OUTPUT + 1 - len(chunks))
        if not value:
            break
        chunks.extend(value)
    os.close(descriptor)
    if len(chunks) > MAX_OUTPUT:
        raise unavailable()
    return bytes(chunks)


def relay(left, right, seconds=3):
    for stream in (left, right):
        stream.setblocking(False)
    selector = selectors.DefaultSelector()
    selector.register(left, selectors.EVENT_READ)
    selector.register(right, selectors.EVENT_READ)
    peers = {left: right, right: left}
    buffers = {left: bytearray(), right: bytearray()}
    open_read = {left: True, right: True}
    shutdown_when_drained = {left: False, right: False}
    deadline = time.monotonic() + seconds
    try:
        while time.monotonic() < deadline and (
            open_read[left] or open_read[right] or buffers[left] or buffers[right]
        ):
            for key, mask in selector.select(0.05):
                current, peer = key.fileobj, peers[key.fileobj]
                if mask & selectors.EVENT_READ and open_read[current]:
                    try:
                        data = current.recv(16_384)
                    except BlockingIOError:
                        data = None
                    except (ConnectionResetError, BrokenPipeError):
                        data = b""
                    if data:
                        buffers[peer].extend(data)
                    elif data == b"":
                        open_read[current] = False
                        shutdown_when_drained[peer] = True
                if mask & selectors.EVENT_WRITE and buffers[current]:
                    try:
                        count = current.send(buffers[current])
                    except BlockingIOError:
                        count = 0
                    except (ConnectionResetError, BrokenPipeError):
                        return
                    del buffers[current][:count]
            for stream in (left, right):
                events = selectors.EVENT_READ if open_read[stream] else 0
                if buffers[stream]:
                    events |= selectors.EVENT_WRITE
                try:
                    if events:
                        selector.modify(stream, events)
                    else:
                        selector.unregister(stream)
                except KeyError:
                    if events:
                        selector.register(stream, events)
                if shutdown_when_drained[stream] and not buffers[stream]:
                    try:
                        stream.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    shutdown_when_drained[stream] = False
        if time.monotonic() >= deadline:
            raise unavailable()
    finally:
        selector.close()


def request(core, kind):
    return {
        "protocol": core.FRAME_PROTOCOL,
        "id": "1",
        "op": "observe",
        "kind": kind,
        "challenge": base64.urlsafe_b64encode(bytes([1 if kind == "main" else 2]) * 32)
        .decode("ascii")
        .rstrip("="),
        "operationId": ("a" if kind == "main" else "b") * 64,
        "minimumWitnessVersion": "1",
        "expectedRootVersion": "7",
        "expectedBindingDigest": ("c" if kind == "main" else "d") * 64,
    }


def fixture_material(core, kind, context, hostname):
    selected = request(core, kind)
    plan = {"fixture": "synthetic-plan", "kind": kind}
    pins = {
        "authorityDomainId": f"{kind}-domain",
        "objectId": f"{kind}-object",
        "witnessId": f"{kind}-witness",
        "observerKeyId": ("e" if kind == "main" else "f") * 64,
    }
    item = {
        "hostname": hostname,
        "dialerUid": DIALER[kind][0],
        "dialerGid": DIALER[kind][1],
        "operationId": selected["operationId"],
        "rootVersion": selected["expectedRootVersion"],
        "bindingDigest": selected["expectedBindingDigest"],
    }
    material = {
        "context": context,
        "clientId": f"{'1' if kind == 'main' else '2' * 1}" * 32 + ".access",
        "clientSecret": ("3" if kind == "main" else "4") * 64,
        "plan": plan,
        "pins": pins,
    }
    return selected, item, material


class View:
    def __init__(self, core, pki, fault, kind):
        self.unix = {"observerUid": OBSERVER_UID, "observerGid": OBSERVER_GID}
        self.config = {}
        self.material = {}
        for name in ("main", "dlq"):
            hostname = pki[name]["hostname"]
            context = pki[name]["client"]
            if name == kind and fault == "wrong-hostname":
                hostname = "wrong-witness.test"
            if name == kind and fault == "wrong-ca":
                context = pki["dlq" if name == "main" else "main"]["client"]
            _selected, item, material = fixture_material(
                core, name, context, hostname
            )
            self.config[name] = item
            self.material[name] = material

    def revalidate(self):
        return None


def signed_response(core, body, material, bad=False):
    kind = body["kind"]
    observation = {
        **material["pins"],
        "challenge": body["challenge"],
        "request": "observe",
        "operationId": body["operationId"],
        "state": {
            "plan": material["plan"],
            "kind": kind,
            "operationId": body["operationId"],
            "state": "RESOLVED",
            "winner": "PENDING",
        },
        "head": {"witnessVersion": "2"},
        "production": False,
        "clean": False,
        "admission": False,
        "ack": False,
        "deletePermitted": False,
        "send": False,
    }
    return {
        "observation": observation,
        "signature": base64.urlsafe_b64encode(b"s" * 64).decode("ascii").rstrip("="),
        "production": bool(bad),
        "clean": False,
        "admission": False,
        "ack": False,
        "deletePermitted": False,
        "send": False,
    }


def tls_server(listener, context, expected_hostname, material, core, fault, output):
    pid = os.fork()
    if pid == 0:
        seen = {"sni": None}
        try:
            context.set_servername_callback(
                lambda _stream, server_name, _context: seen.__setitem__("sni", server_name)
            )
            raw, _ = listener.accept()
            with context.wrap_socket(raw, server_side=True) as stream:
                stream.settimeout(2)
                if fault == "timeout":
                    time.sleep(1)
                    os._exit(0)
                wire = bytearray()
                while b"\r\n\r\n" not in wire and len(wire) < 16_384:
                    data = stream.recv(4096)
                    if not data:
                        raise unavailable()
                    wire.extend(data)
                header, body = bytes(wire).split(b"\r\n\r\n", 1)
                lines = header.decode("ascii").split("\r\n")
                headers = {}
                for line in lines[1:]:
                    name, value = line.split(":", 1)
                    headers[name.lower()] = value.strip()
                length = int(headers["content-length"])
                while len(body) < length:
                    body += stream.recv(length - len(body))
                parsed = json.loads(body)
                envelope = signed_response(
                    core, parsed, material, bad=fault == "bad-response"
                )
                encoded = json.dumps(envelope, separators=(",", ":")).encode("ascii")
                response = (
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                    + f"Content-Length: {len(encoded)}\r\nConnection: close\r\n\r\n".encode("ascii")
                    + encoded
                )
                stream.sendall(response)
                marker = {
                    "accessId": headers.get("cf-access-client-id"),
                    "accessSecret": headers.get("cf-access-client-secret"),
                    "body": parsed,
                    "host": headers.get("host"),
                    "sni": seen["sni"],
                }
                os.write(output, json.dumps(marker, separators=(",", ":")).encode("ascii"))
            os._exit(0)
        except BaseException:
            os._exit(70)
    return pid


def fake_dialer(unix_listener, port, kind, fault):
    pid = os.fork()
    if pid == 0:
        try:
            drop(*DIALER[kind])
            client, _ = unix_listener.accept()
            tag = f"posta-witness-egress/{kind}/v1\0".encode("ascii")
            if fault == "wrong-tag":
                tag = f"posta-witness-egress/{'dlq' if kind == 'main' else 'main'}/v1\0".encode("ascii")
            client.sendall(tag)
            outbound = socket.create_connection(("127.0.0.1", port), timeout=2)
            try:
                relay(client, outbound)
            finally:
                outbound.close()
                client.close()
            os._exit(0)
        except BaseException:
            os._exit(70)
    return pid


def run_case(service, core, pki, kind, fault=None):
    tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    tcp.bind(("127.0.0.1", 0))
    tcp.listen(1)
    port = tcp.getsockname()[1]
    view = View(core, pki, fault, kind)
    selected = request(core, kind)

    record_reader, record_writer = os.pipe2(os.O_CLOEXEC)
    server_pid = tls_server(
        tcp, pki[kind]["server"], pki[kind]["hostname"],
        view.material[kind], core, fault, record_writer,
    )
    os.close(record_writer)
    tcp.close()

    path = Path(service.SOCKETS[kind])
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    unix_listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
    unix_listener.bind(str(path))
    os.chown(path, OBSERVER_UID, OBSERVER_GID)
    os.chmod(path, 0o600)
    unix_listener.listen(1)
    dialer_pid = fake_dialer(unix_listener, port, kind, fault)

    output_reader, output_writer = os.pipe2(os.O_CLOEXEC)
    observer_pid = os.fork()
    if observer_pid == 0:
        try:
            unix_listener.close()
            drop(OBSERVER_UID, OBSERVER_GID)
            backend = service.ObserverBackend(core, view)
            deadline = time.monotonic() + (0.2 if fault == "timeout" else 2)
            try:
                result = backend.observe(selected, deadline)
            except RuntimeError:
                if fault is None:
                    os._exit(71)
                os.write(
                    output_writer,
                    json.dumps({"closed": backend.closed, "rejected": fault}).encode("ascii"),
                )
                os._exit(0)
            if fault is not None:
                os._exit(72)
            os.write(
                output_writer,
                json.dumps(
                    {
                        "closed": backend.closed,
                        "kind": result["kind"],
                        "production": result["signedObservation"]["production"],
                    },
                    separators=(",", ":"),
                ).encode("ascii"),
            )
            os._exit(0)
        except BaseException:
            os._exit(70)
    os.close(output_writer)
    unix_listener.close()
    observer_status = wait(observer_pid, 4)
    output = read_pipe(output_reader)
    dialer_status = terminate(dialer_pid)
    server_status = terminate(server_pid)
    record = read_pipe(record_reader)
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    if observer_status != 0:
        raise unavailable()
    marker = json.loads(output)
    if fault is None:
        if marker != {"closed": False, "kind": kind, "production": False}:
            raise unavailable()
        if dialer_status != 0 or server_status != 0:
            raise unavailable()
        return marker, json.loads(record)
    if marker != {"closed": True, "rejected": fault}:
        raise unavailable()
    return marker, None


def main():
    if sys.platform != "linux" or os.geteuid() != 0 or len(sys.argv) != 3:
        raise unavailable()
    core_path, service_path = sys.argv[1:]
    core = load("posta_witness_observe_core_tls_fixture", core_path)
    service = load("posta_witness_observe_service_tls_fixture", service_path)
    SOCKET_ROOT.mkdir(mode=0o755, exist_ok=False)
    os.chown(SOCKET_ROOT, 0, 0)
    os.chmod(SOCKET_ROOT, 0o755)
    with tempfile.TemporaryDirectory(prefix="posta-witness-tls-") as temporary:
        root = Path(temporary)
        os.chmod(root, 0o755)
        pki = {kind: make_pki(root, kind) for kind in ("main", "dlq")}
        positive = {}
        for kind in ("main", "dlq"):
            marker, record = run_case(service, core, pki, kind)
            material = View(core, pki, None, kind).material[kind]
            if (
                record["sni"] != pki[kind]["hostname"]
                or record["host"] != pki[kind]["hostname"]
                or record["accessId"] != material["clientId"]
                or record["accessSecret"] != material["clientSecret"]
                or record["body"]["kind"] != kind
                or record["body"]["operationId"] != request(core, kind)["operationId"]
            ):
                raise unavailable()
            positive[kind] = marker
        rejected = []
        for fault in ("wrong-hostname", "wrong-ca", "wrong-tag", "bad-response", "timeout"):
            run_case(service, core, pki, "main", fault)
            rejected.append(fault)
    print(
        json.dumps(
            {
                "distinctDestinations": True,
                "gatesFalse": True,
                "httpBound": True,
                "rejected": rejected,
                "scmCredentialsReal": True,
                "syntheticAuthority": False,
                "tlsSniBound": True,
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
